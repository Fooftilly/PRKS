"""PDF text for search: ``text.extract`` and ``derived.asset_text`` (L-S-1 #637; §8.3, §8.7).

The job reads the stored bytes and writes one row per Asset and content
hash; the commands that give an Asset new bytes, or delete it, keep the
rows to the current bytes. The orderings of §8.3 are run with paused
transactions: an extraction against a Work delete and against a content
replace, in both orders. A failed extraction is an outcome, a missing
extractor is not, and a text too long for a ``tsvector`` is cut, not lost.
"""

from __future__ import annotations

import threading
from typing import Any
from unittest import mock

import psycopg

from backend.domain.identity.library_scope import Capability, LibraryScope, library_command
from backend.domain.objects import ingest, replace
from backend.domain.search import text as search_text
from backend.domain.works import commands
from backend.jobs import queue
from backend.jobs.handlers import REGISTRY, HandlerRegistry
from backend.jobs.runner import Outcome, run_job
from backend.storage.objects import LocalFilesystemStorage, WriteSink
from backend.pdf.pdf_text import PDFTextExtractionError, PDFTextExtractorUnavailable
from tests.pg.jobs_fixtures import LEASE
from tests.pg.test_search_refresh import SearchTestCase
from backend.domain.works import work_commands
from tests import works_fixtures
from backend.domain.annotations import annotation_commands


def pdf_bytes(text: str) -> bytes:
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    if text:
        page.insert_text((72, 72), text)
    out = doc.tobytes()
    doc.close()
    return out


class TextTestCase(SearchTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.objects = LocalFilesystemStorage.for_config(self.storage)
        self.extracted: list[str] = []
        self.fake: Any = None

    def registry(self) -> HandlerRegistry:
        registry = REGISTRY.copy()
        search_text.attach(registry, self.objects).extractor = self.extract
        return registry

    def extract(self, path: str) -> search_text.Extracted:
        self.extracted.append(path)
        if self.fake is None:
            return search_text.extract_pdf(path)
        if isinstance(self.fake, BaseException):
            raise self.fake
        if isinstance(self.fake, tuple):
            return search_text.Extracted(self.fake[0], self.fake[1], None)
        return search_text.Extracted(self.fake, False, None)

    def run_jobs(self) -> list[Outcome]:
        registry = self.registry()
        outcomes = []
        while True:
            job = queue.claim(self.db, "test-worker", lease=LEASE)
            if job is None:
                return outcomes
            outcomes.append(run_job(self.db, job, registry=registry, lease=LEASE))

    def pdf_work(self, title: str, text: str, name: str = "p.pdf") -> str:
        return works_fixtures.add_work(self.db, self.ctx, self.storage, title, file_path=self.store_pdf(name, pdf_bytes(text)))

    def asset(self, work_id: str) -> dict[str, Any]:
        return self.sql("SELECT a.id, a.content_sha256 FROM prks.assets a JOIN prks.manifestations m"
                        " ON m.id = a.manifestation_id JOIN prks.works w ON w.primary_manifestation_id = m.id"
                        " WHERE w.id = %s", (work_id,))[0]

    def rows(self, work_id: str) -> list[dict[str, Any]]:
        return self.sql("SELECT t.content_sha256, t.status, t.truncated, t.text FROM derived.asset_text t"
                        " JOIN prks.assets a ON a.id = t.asset_id WHERE a.work_id = %s", (work_id,))

    def all_rows(self) -> int:
        return int(self.scalar("SELECT count(*) FROM derived.asset_text"))

    def found(self, query: str) -> list[str]:
        return self.command(lambda scope: list(search_text.file_text_matches(scope, query)))

    def queued(self) -> list[str]:
        rows = self.sql("SELECT payload->>'asset_id' AS asset_id FROM prks.jobs"
                        " WHERE kind = %s AND state = 'queued' ORDER BY created_at, id", (search_text.KIND,))
        return [row["asset_id"] for row in rows]

    def written(self, data: bytes) -> ingest.IngestedPdf:
        def write(handle: WriteSink) -> None:
            handle.write(data)

        return ingest.store_pdf(self.objects, "replaced.pdf", write)


class ExtractionTests(TextTestCase):
    def test_a_created_pdf_is_queued_extracted_and_found(self) -> None:
        work = self.pdf_work("Paper", "Hello searchable world")
        self.assertEqual(self.queued(), [self.asset(work)["id"]])
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        [row] = self.rows(work)
        self.assertEqual((row["content_sha256"], row["status"], row["truncated"]),
                         (self.asset(work)["content_sha256"], "indexed", False))
        self.assertIn("Hello searchable world", row["text"])
        self.assertEqual(self.found("SEARCHA wor"), [work])
        self.assertEqual(self.found("absent"), [])

    def test_a_work_without_a_pdf_queues_nothing(self) -> None:
        works_fixtures.add_work(self.db, self.ctx, self.storage, "Plain")
        works_fixtures.add_work(self.db, self.ctx, self.storage, "Video", source_url="https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        self.assertEqual(self.queued(), [])

    def test_greek_pdf_text_folds_case_sigma_and_accents(self) -> None:
        work = self.pdf_work("Greek", "")
        self.fake = "Ο Σωκράτης και η Πολιτεία"
        self.run_jobs()
        for query in ("ΣΩΚΡΑΤΗΣ", "σωκρατησ", "σωκρ", "πολιτεια"):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [work])

    def test_an_empty_pdf_is_empty_and_an_unreadable_one_failed(self) -> None:
        empty = self.pdf_work("Empty", "", "e.pdf")
        broken = works_fixtures.add_work(self.db, self.ctx, self.storage, "Broken", file_path=self.store_pdf("b.pdf", b"%PDF-1.4 not a pdf"))
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED, Outcome.SUCCEEDED])
        self.assertEqual([(r["status"], r["text"]) for r in self.rows(empty)], [("empty", "")])
        self.assertEqual([(r["status"], r["text"]) for r in self.rows(broken)], [("failed", "")])

    def test_only_a_pdf_read_to_its_end_without_a_word_has_no_text(self) -> None:
        def without_text(work_id: str) -> bool:
            detail = work_commands.detail(self.db, self.ctx, work_id)
            assert detail is not None
            return detail["pdf_without_text"]

        scan = self.pdf_work("Scan", "")
        self.assertFalse(without_text(scan), "nobody read the file yet")
        self.run_jobs()
        self.assertTrue(without_text(scan))
        self.sql("UPDATE derived.asset_text SET extractor_version = 1 RETURNING asset_id")
        self.assertFalse(without_text(scan), "version 1 could lose the mark of a file that it read in part")
        for title, outcome in (("Words", ("words", False)), ("Long blank start", ("", True)),
                               ("Unreadable", PDFTextExtractionError("extraction_timeout"))):
            with self.subTest(title=title):
                self.fake = outcome
                work = self.pdf_work(title, "", title + ".pdf")
                self.run_jobs()
                self.assertFalse(without_text(work))

    def test_an_extraction_past_its_time_bound_is_failed_not_retried(self) -> None:
        work = self.pdf_work("Slow", "words")
        self.fake = PDFTextExtractionError("extraction_timeout")
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual([(r["status"], r["text"]) for r in self.rows(work)], [("failed", "")])

    def test_a_malformed_extractor_result_is_failed_not_retried(self) -> None:
        from backend.runtime import restricted_process

        for number, result in enumerate(({}, {"text": "\ud800", "empty": False, "truncated": False})):
            work = self.pdf_work("Malformed", f"words {number}", f"m{number}.pdf")
            with self.subTest(result=result), mock.patch.object(
                    restricted_process, "run", return_value=restricted_process.Outcome("ok", result)):
                self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
            self.assertEqual([(r["status"], r["text"]) for r in self.rows(work)], [("failed", "")])

    def test_a_missing_extractor_records_no_outcome(self) -> None:
        work = self.pdf_work("Paper", "words")
        self.fake = PDFTextExtractorUnavailable()
        self.assertEqual(self.run_jobs(), [Outcome.RETRYING])
        self.assertEqual(self.rows(work), [])

    def test_a_repeated_job_reads_nothing_again(self) -> None:
        work = self.pdf_work("Paper", "words")
        self.run_jobs()
        self.command(lambda scope: search_text.queue.enqueue_library_job(
            scope, search_text.KIND, {"asset_id": self.asset(work)["id"]}))
        self.extracted.clear()
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual(self.extracted, [])
        self.assertEqual(len(self.rows(work)), 1)

    def test_a_row_of_an_older_extractor_version_is_not_searched(self) -> None:
        work = self.pdf_work("Paper", "versioned words")
        self.run_jobs()
        self.assertEqual(self.found("versioned"), [work])
        self.sql("UPDATE derived.asset_text SET extractor_version = %s",
                 (search_text.EXTRACTOR_VERSION + 1,))
        self.assertEqual(self.found("versioned"), [])
        self.sql("UPDATE derived.asset_text SET extractor_version = 1")
        self.assertEqual(self.found("versioned"), [work])
        with mock.patch.object(search_text, "EXTRACTOR_VERSION", 3):
            self.assertEqual(self.found("versioned"), [])

    def test_a_text_too_long_for_a_tsvector_is_cut_and_marked(self) -> None:
        work = self.pdf_work("Long", "")
        self.fake = " ".join(f"w{i:07d}" for i in range(200_000))
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        [row] = self.rows(work)
        self.assertEqual((row["status"], row["truncated"]), ("indexed", True))
        self.assertTrue(self.fake.startswith(row["text"]))
        self.assertEqual(self.found("w0000001"), [work])

    def test_a_blank_start_of_a_longer_pdf_is_empty_and_truncated(self) -> None:
        work = self.pdf_work("Scanned", "")
        self.fake = ("   ", True)
        self.run_jobs()
        self.assertEqual([(r["status"], r["truncated"]) for r in self.rows(work)], [("empty", True)])

    def test_only_a_version_1_row_that_may_have_lost_its_flag_is_read_again(self) -> None:
        titles = ("Full", "Empty", "Cut", "Short", "Current")
        full, empty, cut, short, current = (self.pdf_work(t, "", f"{t}.pdf") for t in titles)
        with mock.patch.object(search_text, "MAX_CHARS", 8):
            self.fake = "abcdefgh"
            self.run_jobs()
            for work, change in ((empty, "status = 'empty', text = ''"), (cut, "truncated = true"),
                                 (short, "text = 'abc'")):
                self.sql(f"UPDATE derived.asset_text t SET {change} FROM prks.assets a"
                         " WHERE a.id = t.asset_id AND a.work_id = %s", (work,))
            self.sql("UPDATE derived.asset_text t SET extractor_version = 1 FROM prks.assets a"
                     " WHERE a.id = t.asset_id AND a.work_id <> %s", (current,))
            for work in (full, empty, cut, short, current):
                self.command(lambda scope, work=work: search_text.queue.enqueue_library_job(
                    scope, search_text.KIND, {"asset_id": self.asset(work)["id"]}))
            self.extracted.clear()
            self.fake = ("abcdefgh", True)
            self.run_jobs()
        self.assertEqual(len(self.extracted), 2)
        self.assertEqual([(r["text"], r["truncated"]) for r in self.rows(full)], [("abcdefgh", True)])
        self.assertEqual([(r["text"], r["truncated"]) for r in self.rows(empty)], [("abcdefgh", True)])
        self.assertEqual([r["truncated"] for r in self.rows(current)], [False])

    def test_a_version_past_2_reads_every_version_1_row_again(self) -> None:
        work = self.pdf_work("Short", "short words")
        self.run_jobs()
        self.sql("UPDATE derived.asset_text SET extractor_version = 1")
        with mock.patch.object(search_text, "EXTRACTOR_VERSION", 3):
            self.command(lambda scope: search_text.queue.enqueue_library_job(
                scope, search_text.KIND, {"asset_id": self.asset(work)["id"]}))
            self.extracted.clear()
            self.run_jobs()
        self.assertEqual(len(self.extracted), 1)
        self.assertEqual(self.scalar("SELECT extractor_version FROM derived.asset_text"), 3)

    def test_another_librarys_pdf_is_never_found(self) -> None:
        mine = self.pdf_work("Mine", "shared words", "m.pdf")
        self.bind(self.other_actor().context)
        self.pdf_work("Theirs", "shared words", "t.pdf")
        self.bind(self.actor.context)
        self.run_jobs()
        self.assertEqual(self.all_rows(), 2)
        self.assertEqual(self.found("shared"), [mine])


class CommandTests(TextTestCase):
    def test_a_replace_drops_the_old_text_and_queues_the_new(self) -> None:
        work = self.pdf_work("Paper", "first version")
        self.run_jobs()
        annotation_commands.replace_pdf(self.db, self.ctx, works_fixtures.objects(self.storage), work, lambda handle: handle.write(pdf_bytes("second edition")))
        self.assertEqual(self.rows(work), [])
        self.assertEqual(self.queued(), [self.asset(work)["id"]])
        self.run_jobs()
        self.assertEqual(self.found("second"), [work])
        self.assertEqual(self.found("first"), [])

    def test_a_deleted_work_leaves_no_text(self) -> None:
        work = self.pdf_work("Paper", "doomed words")
        self.run_jobs()
        work_commands.delete(self.db, self.ctx, work)
        self.assertEqual(self.all_rows(), 0)

    def test_a_job_for_a_deleted_asset_writes_nothing(self) -> None:
        work = self.pdf_work("Paper", "words")
        [job] = self.queued()
        work_commands.delete(self.db, self.ctx, work)
        self.run_jobs()
        self.assertEqual(self.scalar("SELECT state FROM prks.jobs WHERE payload->>'asset_id' = %s", job),
                         "succeeded")
        self.assertEqual(self.all_rows(), 0)


class OrderingTests(TextTestCase):
    """§8.3: the Asset row orders an extraction against a delete or a content switch."""

    def setUp(self) -> None:
        super().setUp()
        self.work = self.pdf_work("Paper", "old words")
        found = self.asset(self.work)
        self.asset_id, self.sha256 = str(found["id"]), str(found["content_sha256"])
        self.sql("DELETE FROM prks.jobs")

    def write_old(self, scope: LibraryScope) -> bool:
        return search_text.write_text(scope, self.asset_id, self.sha256, "indexed", "old words", False, None)

    def test_another_library_writes_no_text_for_this_asset(self) -> None:
        library_command(self.db, self.ctx, Capability.EDIT_LIBRARY, self.write_old)
        read = "SELECT text, page_count, xmin::text AS version FROM derived.asset_text"
        before = self.sql(read)
        self.assertEqual(before[0]["text"], "old words")
        other = self.other_actor().context
        for row_security in (True, False):
            if not row_security:
                with psycopg.connect(self.harness.fixture_conninfo(self.database_name), autocommit=True) as conn:
                    conn.execute("ALTER TABLE prks.assets DISABLE ROW LEVEL SECURITY")
                    conn.execute("ALTER TABLE derived.asset_text DISABLE ROW LEVEL SECURITY")
            with self.subTest(row_security=row_security):
                self.assertFalse(library_command(
                    self.db, other, Capability.EDIT_LIBRARY, lambda scope: search_text.write_text(
                        scope, self.asset_id, self.sha256, "indexed", "words of another Library", False, 7)))
                self.assertEqual(self.sql(read), before)

    def test_a_delete_waits_for_an_extraction_then_removes_its_row(self) -> None:
        with self.paused(self.write_old):
            thread, out = self.started(lambda scope: commands.delete_work(scope, self.work))
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertIsNotNone(out[0])
        self.assertEqual(self.all_rows(), 0)

    def test_an_extraction_after_a_delete_that_locked_first_writes_nothing(self) -> None:
        with self.paused(lambda scope: commands.delete_work(scope, self.work)):
            thread, out = self.started(self.write_old)
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertEqual(out, [False])
        self.assertEqual(self.all_rows(), 0)

    def test_a_replace_waits_for_an_extraction_then_removes_its_row(self) -> None:
        written = self.written(pdf_bytes("new words"))
        with self.paused(self.write_old):
            thread, out = self.started(lambda scope: replace.commit(scope, self.objects, self.work, written))
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertIsInstance(out[0], replace.Replaced)
        self.assertEqual(self.rows(self.work), [])

    def test_an_extraction_of_replaced_bytes_writes_nothing(self) -> None:
        written = self.written(pdf_bytes("new words"))
        with self.paused(lambda scope: replace.commit(scope, self.objects, self.work, written)):
            thread, out = self.started(self.write_old)
            self.wait_for_lock_waiter()
        thread.join(10)
        self.assertEqual(out, [False])
        self.assertEqual(self.rows(self.work), [])

    def test_a_job_that_read_old_bytes_writes_nothing_after_a_replace(self) -> None:
        # The job reads the Asset, then extracts outside any transaction;
        # the bytes change in between.
        replaced = threading.Event()

        def extract_then_replace(path: str) -> search_text.Extracted:
            if not replaced.is_set():
                replaced.set()
                annotation_commands.replace_pdf(self.db, self.ctx, works_fixtures.objects(self.storage), self.work, lambda handle: handle.write(pdf_bytes("new words")))
            return search_text.extract_pdf(path)

        self.command(lambda scope: search_text.queue.enqueue_library_job(
            scope, search_text.KIND, {"asset_id": self.asset_id}))
        registry = REGISTRY.copy()
        search_text.attach(registry, self.objects).extractor = extract_then_replace
        job = queue.claim(self.db, "test-worker", lease=LEASE)
        assert job is not None
        self.assertIs(run_job(self.db, job, registry=registry, lease=LEASE), Outcome.SUCCEEDED)
        self.assertEqual(self.rows(self.work), [])
        self.run_jobs()
        [row] = self.rows(self.work)
        self.assertEqual(row["content_sha256"], self.asset(self.work)["content_sha256"])
        self.assertIn("new words", row["text"])

