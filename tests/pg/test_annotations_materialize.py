"""Revision-safe PDF annotation materialization on PostgreSQL (L-A-1 #635).

``backend/domain/annotations/materialize.py`` and the facade's claim, mark
and materialize methods: new bytes under a fresh key, adopted in one command
that rechecks the canonical revision under the Work and Asset locks; the old
key claimed in that command and kept until settled; ``source_locator`` and
other Assets' keys never claimed; refusals that claim the refused output;
failures that leave the Asset as it was; and acknowledgements that hold only
for committed bytes. Interleavings are fixed with ``hold_work_then`` (no
timing) or by acting from inside the write of the rendered bytes, which
runs between the claim check and the command.
"""

from __future__ import annotations

import hashlib
import os
import time
import uuid
from datetime import timedelta
from typing import Any, Optional
from unittest import mock

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.annotations import materialize, operations
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.annotations.store import Document
from backend.domain.objects import lifecycle
from backend.domain.objects.ingest import IngestedPdf
from backend.domain.objects.lifecycle import ObjectMissing, Settled, StoredObject
from backend.domain.works import commands
from backend.domain.entity_ids import generate
from backend.pdf.pdf_materialization import STALE_CODE
from backend.library import PostgresLibrary
from tests import acting_context as facade_context
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage, StorageKey, WriteSink, Writer
from tests.pg.test_annotations import HIGHLIGHT, AnnotationTestCase, annotation
from tests.narrowing import require
from backend.domain.annotations import annotation_commands
from backend.domain.works import work_commands
from tests import works_fixtures
from tests.acting_context import current_context

def rendered(*names: str) -> bytes:
    """A PDF that holds one highlight named (``/NM``) by each of ``names``."""
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page(width=200, height=200)
    for index, name in enumerate(names):
        annot = page.add_highlight_annot(pymupdf.Rect(10, 10 + 20 * index, 90, 25 + 20 * index))
        doc.xref_set_key(annot.xref, "NM", pymupdf.get_pdf_str(name))
    data = doc.tobytes()
    doc.close()
    return data


RENDERED = rendered(HIGHLIGHT["id"])


def writing(data: bytes, before: Any = None) -> Writer:
    """A ``Writer`` of ``data``; ``before()`` runs first, while the viewer's bytes arrive."""

    def write(sink: WriteSink) -> None:
        if before is not None:
            before()
        sink.write(data)

    return write


class MaterializeTestCase(AnnotationTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.objects = LocalFilesystemStorage.for_config(self.storage)
        # One key per write, whatever qpdf is installed: the linearized case is built by hand.
        patcher = mock.patch.dict(os.environ, {"PRKS_PDF_LINEARIZE": "0"})
        patcher.start()
        self.addCleanup(patcher.stop)

    # -- state ------------------------------------------------------------------

    def asset(self, work_id: str) -> dict[str, Any]:
        (row,) = self.sql("SELECT id, storage_locator, source_locator, content_sha256, byte_size,"
                          " canonical_annotation_set_revision AS canonical,"
                          " materialized_pdf_annotation_revision AS materialized"
                          " FROM prks.assets WHERE work_id = %s", (work_id,))
        return row

    def claims(self) -> set[str]:
        return {row["name"] for row in self.sql("SELECT name FROM prks.object_cleanup_claims")}

    def names(self) -> set[str]:
        return {key.name for key in self.objects.iter_keys(NAMESPACE_ASSET_OBJECTS)}

    def read(self, name: str) -> bytes:
        with self.objects.open_read(StorageKey(NAMESPACE_ASSET_OBJECTS, name)) as handle:
            return handle.read()

    def edited(self, work_id: str) -> int:
        """One annotation created on ``work_id``; returns the canonical revision."""
        self.create(work_id, HIGHLIGHT)
        return self.asset(work_id)["canonical"]

    def settle_all(self) -> Any:
        return lifecycle.retry_claims(self.db, self.objects)

    def sweep(self) -> int:
        return lifecycle.sweep(self.db, self.objects, grace=timedelta(0), now=time.time() + 60)

    # -- writes -----------------------------------------------------------------

    def shown_document(self, work_id: str) -> Document:
        """The document the viewer renders; a Work without one still gets an answer about the Work."""
        rows = self.sql("SELECT id, ingest_sha256 FROM prks.assets WHERE work_id = %s", (work_id,))
        return Document(str(rows[0]["id"]), str(rows[0]["ingest_sha256"])) if rows else Document("AS-none", "0" * 64)

    def materialize(self, work_id: str, claim: Any, data: bytes = RENDERED, before: Any = None,
                    source: Optional[Document] = None) -> dict[str, Any]:
        return annotation_commands.materialize_pdf(self.db, self.ctx, works_fixtures.objects(self.storage), work_id,
                                                   writing(data, before), claim, source or self.shown_document(work_id))

    def put(self, data: bytes) -> StoredObject:
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, uuid.uuid4().hex + ".pdf")
        info = self.objects.put_new(key, writing(data))
        assert info.sha256 is not None
        return StoredObject(key, info.size, info.sha256, info.version)

    def written(self, data: bytes = RENDERED, *, linearized: Optional[bytes] = None) -> IngestedPdf:
        source = self.put(data)
        working = self.put(linearized) if linearized is not None else source
        return IngestedPdf(source, working, "ok" if linearized is not None else "off")

    def commit(self, work_id: str, written: IngestedPdf, claim: Any, ctx: Any = None) -> Any:
        return self.run_command(lambda scope: self.commit_in(scope, work_id, written, claim), ctx)

    def commit_in(self, scope: LibraryScope, work_id: str, written: IngestedPdf, claim: Any) -> Any:
        return materialize.commit(scope, self.objects, work_id, written, claim, self.shown_document(work_id), frozenset({HIGHLIGHT["id"]}))

    def assert_refused(self, code: str, call: Any) -> None:
        error = LookupError if code == materialize.NOT_FOUND else ValueError
        with self.assertRaises(error) as caught:
            call()
        self.assertEqual(str(caught.exception), code)


class SuccessTests(MaterializeTestCase):
    def test_the_rendered_bytes_become_the_works_pdf_at_the_claimed_revision(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        before = self.asset(work_id)
        old_bytes = self.read(before["storage_locator"])
        done = self.materialize(work_id, canonical)
        after = self.asset(work_id)
        digest = hashlib.sha256(RENDERED).hexdigest()
        self.assertNotEqual(after["storage_locator"], before["storage_locator"])
        self.assertEqual((after["content_sha256"], after["byte_size"], after["canonical"], after["materialized"]),
                         (digest, len(RENDERED), canonical, canonical))
        self.assertEqual(self.read(after["storage_locator"]), RENDERED)
        self.assertEqual(done, {"work_id": work_id, "file_path": works_fixtures.content_url(after["id"], RENDERED),
                                "content_sha256": digest, "byte_size": len(RENDERED),
                                "export_sha256": digest, "export_byte_size": len(RENDERED),
                                "materialized_pdf_annotation_revision": canonical,
                                "canonical_annotation_set_revision": canonical, "stale": False,
                                "pdf_missing_annotation_ids": []})
        self.assertEqual(self.objects.verify(StorageKey(NAMESPACE_ASSET_OBJECTS, after["storage_locator"]), digest),
                         True)
        # Nothing was modified in place: the upload still holds its bytes, as the Asset's source.
        self.assertEqual(self.read(before["storage_locator"]), old_bytes)
        self.assertEqual(self.claims(), set())
        self.assertEqual((after["id"], after["source_locator"]), (before["id"], before["storage_locator"]))
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, work_id))["file_path"], done["file_path"])
        status = require(annotation_commands.materialization(self.db, self.ctx, work_id))
        self.assertEqual((status["stale"], status["code"]), (False, None))
        self.assertEqual(works_fixtures.accept_materialization_claim(self.db, self.ctx, work_id, canonical), canonical)
        self.assertEqual(works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical), canonical)

    def test_annotations_unchanged_while_rendering_are_left_as_they_are(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        self.send(self.op("SET_PDF_ANNOTATION", work_id, annotation(color="#010101"), 0))
        canonical = self.asset(work_id)["canonical"]
        listed, state = self.listed(work_id), annotation_commands.state(self.db, self.ctx, work_id)
        self.materialize(work_id, canonical)
        # Materialization changes the bytes, never the annotation set or its revisions.
        self.assertEqual((self.listed(work_id), annotation_commands.state(self.db, self.ctx, work_id)), (listed, state))
        self.assertEqual(self.asset(work_id)["canonical"], canonical)
        # The next edit makes the new bytes stale again.
        self.send(self.op("SET_PDF_ANNOTATION", work_id, annotation(color="#020202"), 1))
        self.assertEqual(require(annotation_commands.materialization(self.db, self.ctx, work_id))["stale"], True)
        self.assert_refused(STALE_CODE, lambda: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical))

    def test_a_linearized_write_claims_its_raw_intermediate(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        old = self.asset(work_id)["storage_locator"]
        written = self.written(RENDERED, linearized=RENDERED + b"% linearized\n")
        done = self.commit(work_id, written, canonical)
        self.assertIsInstance(done, materialize.Materialized)
        after = self.asset(work_id)
        self.assertEqual((after["storage_locator"], after["content_sha256"]),
                         (written.working.key.name, written.working.sha256))
        self.assertEqual(self.claims(), {written.source.key.name})
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 1})
        self.assertEqual(self.names(), {old, written.working.key.name})


    def test_a_linearized_write_reports_the_uploaded_export_beside_the_stored_bytes(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        linearized = RENDERED + b"% linearized\n"
        with mock.patch("backend.domain.objects.ingest._linearized",
                        lambda storage, source, name, context: (self.put(linearized), "ok")):
            done = self.materialize(work_id, canonical)
        after = self.asset(work_id)
        self.assertEqual((done["content_sha256"], done["byte_size"]),
                         (hashlib.sha256(linearized).hexdigest(), len(linearized)))
        self.assertEqual((after["content_sha256"], self.read(after["storage_locator"])),
                         (done["content_sha256"], linearized))
        # The export is what the viewer sent, so it can tell its own document
        # from a replacement after the server rewrote the bytes.
        self.assertEqual((done["export_sha256"], done["export_byte_size"]),
                         (hashlib.sha256(RENDERED).hexdigest(), len(RENDERED)))


class MissingAnnotationTests(MaterializeTestCase):
    """Bytes that lack annotations of the set are current, and say which ones they lack."""

    def missing(self, work_id: str) -> list[str]:
        (row,) = self.sql("SELECT pdf_missing_annotation_ids AS missing FROM prks.assets WHERE work_id = %s",
                          (work_id,))
        return list(row["missing"])

    def test_the_bytes_are_current_and_name_what_they_lack(self) -> None:
        work_id = self.add_pdf_work()
        self.edited(work_id)
        self.create(work_id, annotation(id="stamp-1", type=13))
        canonical = self.asset(work_id)["canonical"]
        done = self.materialize(work_id, canonical)
        self.assertEqual((done["stale"], done["pdf_missing_annotation_ids"]), (False, ["stamp-1"]))
        self.assertEqual(self.asset(work_id)["materialized"], canonical)
        status = require(annotation_commands.materialization(self.db, self.ctx, work_id))
        self.assertEqual((status["stale"], status["pdf_missing_annotation_ids"]), (False, ["stamp-1"]))
        snapshot = require(annotation_commands.snapshot(self.db, self.ctx, work_id))
        self.assertEqual(snapshot["pdf_missing_annotation_ids"], ["stamp-1"])
        # The next export that holds every annotation clears the list.
        self.materialize(work_id, canonical, rendered(HIGHLIGHT["id"], "stamp-1"))
        self.assertEqual(self.missing(work_id), [])

    def test_names_of_annotations_outside_the_set_change_nothing(self) -> None:
        work_id = self.add_pdf_work()
        other = self.add_pdf_work()
        canonical = self.edited(work_id)
        self.create(other, annotation(id="elsewhere"))
        done = self.materialize(work_id, canonical, rendered(HIGHLIGHT["id"], "elsewhere", "nowhere"))
        self.assertEqual(done["pdf_missing_annotation_ids"], [])
        self.assertEqual(self.missing(other), [])

    def test_the_list_describes_the_stored_working_copy_not_the_upload(self) -> None:
        work_id = self.add_pdf_work()
        self.edited(work_id)
        self.create(work_id, annotation(id="ann-2"))
        canonical = self.asset(work_id)["canonical"]
        working = rendered(HIGHLIGHT["id"])
        with mock.patch("backend.domain.objects.ingest._linearized",
                        lambda storage, source, name, context: (self.put(working), "ok")):
            done = self.materialize(work_id, canonical, rendered(HIGHLIGHT["id"], "ann-2"))
        self.assertEqual(self.read(self.asset(work_id)["storage_locator"]), working)
        self.assertEqual(done["pdf_missing_annotation_ids"], ["ann-2"])

    def test_bytes_that_cannot_be_read_lack_the_whole_set(self) -> None:
        work_id = self.add_pdf_work()
        self.edited(work_id)
        self.create(work_id, annotation(id="ann-2"))
        canonical = self.asset(work_id)["canonical"]
        done = self.materialize(work_id, canonical, b"%PDF-1.4\n% not a readable document\n" + b"x" * 512)
        self.assertEqual((done["stale"], done["pdf_missing_annotation_ids"]), (False, [HIGHLIGHT["id"], "ann-2"]))

    def test_bytes_nothing_could_read_change_neither_revision_nor_list(self) -> None:
        from backend.pdf.pdf_text import PDFTextExtractorBusy, PDFTextExtractorUnavailable
        from backend.runtime import restricted_process

        work_id = self.add_pdf_work()
        self.edited(work_id)
        self.create(work_id, annotation(id="stamp-1", type=13))
        canonical = self.asset(work_id)["canonical"]
        self.materialize(work_id, canonical)
        self.create(work_id, annotation(id="ann-3"))
        newer = self.asset(work_id)["canonical"]
        before = (self.asset(work_id), self.missing(work_id))
        no_slot = restricted_process.MemoryBudget(1)
        no_slot.reserve(1, 0)
        with mock.patch.object(restricted_process, "_budget", no_slot), \
                mock.patch.object(annotation_commands, "ANNOTATION_NAMES_TIMEOUT_SECONDS", 0.2), \
                self.assertRaises(PDFTextExtractorBusy):
            self.materialize(work_id, newer, rendered(HIGHLIGHT["id"], "stamp-1", "ann-3"))
        with mock.patch.object(restricted_process.platform, "system", return_value="Windows"), \
                self.assertRaises(PDFTextExtractorUnavailable):
            self.materialize(work_id, newer, rendered(HIGHLIGHT["id"], "stamp-1", "ann-3"))
        self.assertEqual((self.asset(work_id), self.missing(work_id)), before)
        done = self.materialize(work_id, newer, rendered(HIGHLIGHT["id"], "stamp-1", "ann-3"))
        self.assertEqual((done["materialized_pdf_annotation_revision"], done["pdf_missing_annotation_ids"]),
                         (newer, []))

    def test_a_replaced_pdf_lacks_nothing_until_it_is_materialized(self) -> None:
        work_id = self.add_pdf_work()
        self.edited(work_id)
        self.create(work_id, annotation(id="stamp-1", type=13))
        self.materialize(work_id, self.asset(work_id)["canonical"])
        self.assertEqual(self.missing(work_id), ["stamp-1"])
        replaced = annotation_commands.replace_pdf(self.db, self.ctx, works_fixtures.objects(self.storage), work_id,
                                                   writing(RENDERED + b"replaced"))
        self.assertEqual((replaced["stale"], replaced["pdf_missing_annotation_ids"]), (True, []))
        self.assertEqual(self.missing(work_id), [])


class RenderingRaceTests(MaterializeTestCase):
    def test_an_edit_while_rendering_makes_the_output_stale(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        before, names = self.asset(work_id), self.names()
        edit = self.op("SET_PDF_ANNOTATION", work_id, annotation(color="#0A0A0A"), 0)
        self.assert_refused(STALE_CODE, lambda: self.materialize(work_id, canonical, before=lambda: self.send(edit)))
        after = self.asset(work_id)
        self.assertEqual((after["storage_locator"], after["content_sha256"], after["materialized"]),
                         (before["storage_locator"], before["content_sha256"], 0))
        self.assertEqual(after["canonical"], canonical + 1)
        # The refused output is claimed in the refusing command; the old bytes are kept.
        (output,) = self.names() - names
        self.assertEqual(self.claims(), {output})
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 1})
        self.assertEqual(self.names(), names)

    def test_a_delete_while_rendering_makes_the_output_stale(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        delete = self.op("DELETE_PDF_ANNOTATION", work_id, HIGHLIGHT, 0)
        self.assert_refused(STALE_CODE, lambda: self.materialize(work_id, canonical, before=lambda: self.send(delete)))
        self.assertEqual((self.asset(work_id)["materialized"], self.listed(work_id)), (0, []))
        self.assertEqual(len(self.claims()), 1)
        # Rendering the set as it now is succeeds.
        self.materialize(work_id, canonical + 1)
        self.assertEqual(self.asset(work_id)["materialized"], canonical + 1)

    def test_an_edit_holding_the_locks_is_seen_by_the_commit(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        written = self.written()
        edited, refused = self.hold_work_then(
            lambda scope: operations.apply_set(scope, work_id, {"annotation_id": HIGHLIGHT["id"],
                                                                "annotation": annotation(color="#0B0B0B")}, 0),
            lambda scope: self.commit_in(scope, work_id, written, canonical))
        self.assertEqual((edited[1]["code"], refused), ("ACKNOWLEDGED", STALE_CODE))
        self.assertEqual(self.asset(work_id)["materialized"], 0)
        self.assertEqual(self.claims(), {written.working.key.name})

    def test_a_commit_holding_the_locks_is_seen_by_an_edit(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        written = self.written()
        done, edited = self.hold_work_then(
            lambda scope: self.commit_in(scope, work_id, written, canonical),
            lambda scope: operations.apply_set(scope, work_id, {"annotation_id": HIGHLIGHT["id"],
                                                                "annotation": annotation(color="#0C0C0C")}, 0))
        self.assertIsInstance(done, materialize.Materialized)
        self.assertEqual(edited[1]["code"], "ACKNOWLEDGED")
        after = self.asset(work_id)
        # The edit came after the bytes: they are current for the revision they claimed, now stale.
        self.assertEqual((after["storage_locator"], after["materialized"], after["canonical"]),
                         (written.working.key.name, canonical, canonical + 1))


class ConcurrencyTests(MaterializeTestCase):
    def test_two_materializations_of_one_asset_hold_the_locks_in_turn(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        old = self.asset(work_id)["storage_locator"]
        first, second = self.written(RENDERED + b"1"), self.written(RENDERED + b"22")
        one, two = self.hold_work_then(lambda scope: self.commit_in(scope, work_id, first, canonical),
                                       lambda scope: self.commit_in(scope, work_id, second, canonical))
        self.assertEqual((one.replaced, two.replaced), (old, first.working.key.name))
        after = self.asset(work_id)
        self.assertEqual((after["storage_locator"], after["byte_size"], after["materialized"]),
                         (second.working.key.name, len(RENDERED) + 2, canonical))
        self.assertEqual(self.claims(), {first.working.key.name})
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 1})
        self.assertEqual(self.read(after["storage_locator"]), RENDERED + b"22")

    def test_concurrent_materializations_leave_one_object_named(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        old = self.asset(work_id)["storage_locator"]
        results = self.concurrently([
            (lambda n=n: self.materialize(work_id, canonical, RENDERED + bytes([65 + n]) * (n + 1)))
            for n in range(4)
        ])
        named = self.asset(work_id)["storage_locator"]
        self.assertIn(self.asset(work_id)["content_sha256"], [result["content_sha256"] for result in results])
        written = self.names() - {old}
        self.assertEqual(len(written), 4)
        # Every other write is claimed; the named one and the upload survive settle.
        self.assertEqual(self.claims(), written - {named})
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 3})
        self.assertEqual(self.names(), {named, old})
        self.assertEqual(works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical), canonical)

    def test_a_work_delete_holding_the_work_refuses_the_commit(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        old = self.asset(work_id)["storage_locator"]
        written = self.written()
        deleted, refused = self.hold_work_then(lambda scope: commands.delete_work(scope, work_id),
                                               lambda scope: self.commit_in(scope, work_id, written, canonical))
        self.assertIsNotNone(deleted)
        self.assertEqual(refused, materialize.NOT_FOUND)
        self.assertEqual(self.claims(), {old, written.working.key.name})
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 2})
        self.assertEqual(self.names(), set())

    def test_a_commit_holding_the_work_is_released_by_the_delete(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        old = self.asset(work_id)["storage_locator"]
        written = self.written()
        done, deleted = self.hold_work_then(lambda scope: self.commit_in(scope, work_id, written, canonical),
                                            lambda scope: commands.delete_work(scope, work_id))
        self.assertIsInstance(done, materialize.Materialized)
        self.assertIsNotNone(deleted)
        self.assertEqual(self.claims(), {old, written.working.key.name})

    def test_a_work_deleted_while_rendering_is_not_found(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        names = self.names()
        self.assert_refused(materialize.NOT_FOUND, lambda: self.materialize(
            work_id, canonical, before=lambda: work_commands.delete(self.db, self.ctx, work_id)))
        self.assertEqual(self.claims(), self.names())
        self.assertEqual(len(self.names() - names), 1)
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 2})


class FailureTests(MaterializeTestCase):
    def test_output_missing_before_adoption_fails_and_changes_nothing(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        before = self.asset(work_id)
        written = self.written()
        self.objects.delete(written.working.key)
        with self.assertRaises(ObjectMissing):
            self.commit(work_id, written, canonical)
        self.assertEqual(self.asset(work_id), before)
        self.assertEqual(self.claims(), set())

    def test_output_replaced_before_adoption_fails_and_changes_nothing(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        before = self.asset(work_id)
        for replacement in (RENDERED + b"longer", RENDERED[:-1] + b"y"):  # another size; the same size
            with self.subTest(size=len(replacement)):
                written = self.written()
                self.objects.replace(written.working.key, writing(replacement))
                with self.assertRaises(ObjectMissing):
                    self.commit(work_id, written, canonical)
                self.assertEqual(self.asset(work_id), before)
        self.assertEqual(self.claims(), set())
        # The unadopted writes are orphans: the sweep claims them, the Asset's bytes stay.
        self.assertEqual(self.sweep(), 2)
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 2})
        self.assertEqual(self.names(), {before["storage_locator"]})

    def test_a_failure_after_adoption_rolls_the_command_back(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        before = self.asset(work_id)
        names = self.names()
        real = lifecycle.replace_object

        def then_fail(*args: Any, **kwargs: Any) -> Any:
            real(*args, **kwargs)
            raise RuntimeError("fails after the switch")

        with mock.patch.object(lifecycle, "replace_object", side_effect=then_fail), \
                self.assertRaises(RuntimeError):
            self.materialize(work_id, canonical)
        self.assertEqual(self.asset(work_id), before)
        self.assertEqual(self.claims(), set())
        self.assertEqual(self.sweep(), 1)
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 1})
        self.assertEqual(self.names(), names)
        # Nothing was acknowledged; a retry succeeds.
        self.assert_refused(STALE_CODE, lambda: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical))
        self.materialize(work_id, canonical)
        self.assertEqual(self.asset(work_id)["materialized"], canonical)

    def test_a_write_that_fails_publishes_nothing(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        before, names = self.asset(work_id), self.names()

        def broken(sink: WriteSink) -> None:
            sink.write(RENDERED[:10])
            raise OSError("the upload broke off")

        with self.assertRaises(OSError):
            annotation_commands.materialize_pdf(self.db, self.ctx, works_fixtures.objects(self.storage), work_id, broken, canonical,
                                                self.shown_document(work_id))
        self.assertEqual((self.asset(work_id), self.names(), self.claims()), (before, names, set()))


class RetentionTests(MaterializeTestCase):
    def test_the_old_object_is_kept_until_its_claim_is_settled(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        self.materialize(work_id, canonical)
        old = self.asset(work_id)["storage_locator"]
        self.materialize(work_id, canonical, RENDERED + b"again")
        self.assertEqual(self.read(old), RENDERED, "a reader of the old key still gets its bytes")
        self.assertEqual(self.claims(), {old})
        self.assertIs(lifecycle.settle(self.db, self.objects, StorageKey(NAMESPACE_ASSET_OBJECTS, old)),
                      Settled.REMOVED)
        self.assertNotIn(old, self.names())

    def test_a_key_another_asset_names_is_not_claimed(self) -> None:
        source, working = self.put(b"%PDF-1.4 pristine"), self.put(b"%PDF-1.4 linearized upload")
        work_id = self.add_uploaded(source, working)
        shared = working.key.name
        sibling = works_fixtures.add_work(self.db, self.ctx, self.storage, "Sibling", file_path=f"/api/pdfs/{shared}")
        canonical = self.edited(work_id)
        self.materialize(work_id, canonical)
        self.assertEqual(self.claims(), set())
        self.assertEqual(self.asset(sibling)["storage_locator"], shared)
        self.assertIn(shared, self.names())
        # Once the sibling lets go, the key is claimed and settled.
        work_commands.delete(self.db, self.ctx, sibling)
        self.assertEqual(self.claims(), {shared})
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 1})

    def add_uploaded(self, source: StoredObject, working: StoredObject) -> str:
        """A Work whose working object is a linearized copy of its upload."""
        work_id = generate("W")
        new = commands.NewWork(
            work_id=work_id, manifestation_id=generate("MF"), title="Uploaded", asset_id=generate("AS"),
            asset=commands.NewAsset(source=commands.ManagedFile(
                storage_locator=working.key.name, sha256=working.sha256, byte_size=working.size,
                version=working.version, source=source, ingest_sha256=source.sha256)))
        self.run_command(lambda scope: commands.create_work(scope, new, objects=self.objects))
        return work_id

    def test_the_pristine_source_is_kept(self) -> None:
        source, working = self.put(b"%PDF-1.4 pristine"), self.put(b"%PDF-1.4 linearized upload")
        work_id = self.add_uploaded(source, working)
        canonical = self.edited(work_id)
        self.materialize(work_id, canonical)
        after = self.asset(work_id)
        self.assertEqual(after["source_locator"], source.key.name)
        self.assertEqual(self.claims(), {working.key.name})
        self.assertEqual(self.settle_all(), {Settled.REMOVED: 1})
        self.assertEqual(self.read(source.key.name), b"%PDF-1.4 pristine")
        # A second materialization claims the first one's bytes, never the source.
        self.materialize(work_id, canonical, RENDERED + b"again")
        self.assertEqual(self.claims(), {after["storage_locator"]})
        self.assertEqual(self.asset(work_id)["source_locator"], source.key.name)


class ClaimTests(MaterializeTestCase):
    def test_invalid_future_and_stale_claims_write_nothing(self) -> None:
        work_id = self.add_pdf_work()
        self.edited(work_id)
        self.send(self.op("SET_PDF_ANNOTATION", work_id, annotation(color="#0D0D0D"), 0))
        canonical = self.asset(work_id)["canonical"]
        names = self.names()
        for claim in (True, float(canonical), str(canonical), None, -1, canonical + 1, canonical - 1, 0):
            with self.subTest(claim=claim):
                for call in (lambda claim=claim: works_fixtures.accept_materialization_claim(self.db, self.ctx, work_id, claim),
                             lambda claim=claim: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, claim),
                             lambda claim=claim: self.materialize(work_id, claim)):
                    self.assert_refused(STALE_CODE, call)
                # The claim is checked before any byte is written.
                self.assertEqual((self.names(), self.claims()), (names, set()))
                # Rechecked in the command too.
                written = self.written()
                self.assertEqual(self.commit(work_id, written, claim), STALE_CODE)
                self.assertIn(written.working.key.name, self.claims())
                self.settle_all()
        self.assertEqual(self.asset(work_id)["materialized"], 0)

    def test_no_non_integer_claim_or_revision_is_an_acknowledgement(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        self.materialize(work_id, canonical)
        self.send(self.op("SET_PDF_ANNOTATION", work_id, annotation(color="#0F0F0F"), 0))
        before = annotation_commands.materialization(self.db, self.ctx, work_id)
        for bad in (True, False, 1.0, 1.9, "1", [], {}):
            with self.subTest(value=repr(bad)):
                self.assert_refused(STALE_CODE, lambda bad=bad: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, bad))
                self.assert_refused(STALE_CODE, lambda bad=bad: works_fixtures.mark_materialized(self.db, self.ctx, work_id, at_revision=bad))
                self.assertEqual(annotation_commands.materialization(self.db, self.ctx, work_id), before)

    def test_no_acknowledgement_without_committed_bytes(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        self.assertEqual(works_fixtures.accept_materialization_claim(self.db, self.ctx, work_id, canonical), canonical)
        # Accepting a claim is not materializing: nothing was committed for it.
        self.assert_refused(STALE_CODE, lambda: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical))
        self.materialize(work_id, canonical)
        self.assertEqual(works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical), canonical)
        # The committed object gone (or of another size): no acknowledgement either.
        stored = self.asset(work_id)["storage_locator"]
        self.objects.replace(StorageKey(NAMESPACE_ASSET_OBJECTS, stored), writing(b"truncated"))
        self.assert_refused(STALE_CODE, lambda: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical))
        self.objects.delete(StorageKey(NAMESPACE_ASSET_OBJECTS, stored))
        self.assert_refused(STALE_CODE, lambda: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical))

    def test_marking_only_lowers_the_materialized_revision(self) -> None:
        work_id = self.add_pdf_work()
        self.edited(work_id)
        self.send(self.op("SET_PDF_ANNOTATION", work_id, annotation(color="#0E0E0E"), 0))
        canonical = self.asset(work_id)["canonical"]
        # SQLite marks the canonical revision here; PostgreSQL has no bytes that embed it.
        self.assert_refused(STALE_CODE, lambda: works_fixtures.mark_materialized(self.db, self.ctx, work_id, at_revision=1))
        self.assertEqual(works_fixtures.mark_materialized(self.db, self.ctx, work_id), 0)
        self.materialize(work_id, canonical)
        self.assertEqual(works_fixtures.mark_materialized(self.db, self.ctx, work_id), canonical)
        for bad in (canonical + 1, True, "1", -1):
            with self.subTest(at_revision=bad):
                self.assert_refused(STALE_CODE, lambda bad=bad: works_fixtures.mark_materialized(self.db, self.ctx, work_id, at_revision=bad))
        self.assertEqual(works_fixtures.mark_materialized(self.db, self.ctx, work_id, at_revision=canonical - 1), canonical - 1)
        self.assertEqual(require(annotation_commands.materialization(self.db, self.ctx, work_id))["stale"], True)
        self.assertEqual(works_fixtures.mark_materialized(self.db, self.ctx, "W-" + "E" * 32), 0)

    def test_a_work_without_a_managed_pdf_or_missing(self) -> None:
        video = works_fixtures.add_work(self.db, self.ctx, self.storage, "Video", source_url="https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        for work_id in (video, "W-" + "E" * 32):
            with self.subTest(work_id=work_id):
                for call in (lambda work_id=work_id: works_fixtures.accept_materialization_claim(self.db, self.ctx, work_id, 0),
                             lambda work_id=work_id: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, 0),
                             lambda work_id=work_id: self.materialize(work_id, 0)):
                    self.assert_refused(materialize.NOT_FOUND, call)
        self.assertEqual(self.names(), set())


class AccessTests(MaterializeTestCase):
    def test_another_library_cannot_materialize_or_acknowledge(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        before, names = self.asset(work_id), self.names()
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            for call in (lambda: works_fixtures.accept_materialization_claim(self.db, self.ctx, work_id, canonical),
                         lambda: works_fixtures.mark_materialized_if_claim_current(self.db, self.ctx, self.storage, work_id, canonical),
                         lambda: self.materialize(work_id, canonical)):
                self.assert_refused(materialize.NOT_FOUND, call)
            self.assertEqual(works_fixtures.mark_materialized(self.db, self.ctx, work_id), 0)
        self.assertEqual(self.names(), names)
        written = self.written()
        self.assertEqual(self.commit(work_id, written, canonical, other.context), materialize.NOT_FOUND)
        self.assertEqual(self.asset(work_id), before)

    def test_names_of_another_librarys_annotations_change_neither_library(self) -> None:
        work_id = self.add_pdf_work()
        self.edited(work_id)
        self.create(work_id, annotation(id="shared"))
        canonical = self.asset(work_id)["canonical"]
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            theirs = self.add_pdf_work("o.pdf")
            self.create(theirs, annotation(id="shared"))
            self.create(theirs, annotation(id="theirs-only"))
            their_asset = self.asset(theirs)
        done = self.materialize(work_id, canonical, rendered(HIGHLIGHT["id"], "theirs-only"))
        self.assertEqual(done["pdf_missing_annotation_ids"], ["shared"])
        with facade_context.acting_as(other.context):
            self.assertEqual(self.asset(theirs), their_asset)
            status = require(annotation_commands.materialization(self.db, self.ctx, theirs))
            self.assertEqual(status["pdf_missing_annotation_ids"], [])

    def test_a_reader_is_refused_before_any_byte_is_written(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        names = self.names()
        reader = self.reader_context()
        with facade_context.acting_as(reader):
            for call in (lambda: self.materialize(work_id, canonical),
                         lambda: works_fixtures.mark_materialized(self.db, self.ctx, work_id, at_revision=0)):
                with self.assertRaises(AccessRefused) as caught:
                    call()
                self.assertIs(caught.exception.refusal, Refusal.FORBIDDEN)
            # Reading the claim's validity is a read.
            self.assertEqual(works_fixtures.accept_materialization_claim(self.db, self.ctx, work_id, canonical), canonical)
        self.assertEqual((self.names(), self.asset(work_id)["materialized"]), (names, 0))


class RestartTests(MaterializeTestCase):
    def test_the_revisions_and_bytes_survive_a_restart(self) -> None:
        work_id = self.add_pdf_work()
        canonical = self.edited(work_id)
        done = self.materialize(work_id, canonical)
        self.send(self.op("SET_PDF_ANNOTATION", work_id, annotation(color="#0F0F0F"), 0))
        self.db.close()
        self.db = Database(DatabaseConfig(conninfo=self.db_conninfo, role="test", pool_min=0, pool_max=2))
        self.addCleanup(self.db.close)
        library = PostgresLibrary(self.db, storage=self.storage)
        status = require(annotation_commands.materialization(library.database, current_context(), work_id))
        self.assertEqual((status["canonical_annotation_set_revision"], status["materialized_pdf_annotation_revision"],
                          status["stale"]), (canonical + 1, canonical, True))
        self.assertEqual(require(work_commands.detail(library.database, current_context(), work_id))["file_path"], done["file_path"])
        self.assertEqual(self.read(self.asset(work_id)["storage_locator"]), RENDERED)
        self.assertEqual((self.claims(), self.asset(work_id)["source_locator"]), (set(), "p.pdf"))
        annotation_commands.materialize_pdf(library.database, current_context(), works_fixtures.objects(library.storage), work_id, writing(RENDERED + b"later"), canonical + 1,
                                            self.shown_document(work_id))
        self.assertEqual(works_fixtures.mark_materialized_if_claim_current(library.database, current_context(), library.storage, work_id, canonical + 1), canonical + 1)


def _link(annotation_id: str) -> dict[str, Any]:
    return {"id": annotation_id, "type": 2, "pageIndex": 0, "uri": "https://example.test/doc",
            "rect": {"origin": {"x": 10, "y": 10}, "size": {"width": 40, "height": 12}}}


class AdoptionTests(MaterializeTestCase):
    """Byte-only user markup adopted into the set (the retired ``tests/test_pdf_annotation_adopt.py``)."""

    def setUp(self) -> None:
        super().setUp()
        self.work = self.add_pdf_work()

    def ids(self) -> set[str]:
        return {row["id"] for row in self.sql("SELECT id FROM prks.annotations WHERE work_id = %s", (self.work,))}

    def current(self) -> dict[str, Any]:
        """Commit bytes for the canonical set, so the bytes no longer lag it."""
        canonical = self.asset(self.work)["canonical"]
        if canonical:
            self.materialize(self.work, canonical)
        state = require(annotation_commands.materialization(self.db, self.ctx, self.work))
        self.assertFalse(state["stale"])
        return state

    def adopt(self, items: list[Any]) -> dict[str, Any]:
        return works_fixtures.adopt_markup(self.db, self.ctx, self.work, items)

    def assert_stale_refusal(self, items: list[Any]) -> None:
        before = annotation_commands.materialization(self.db, self.ctx, self.work)
        with self.assertRaises(operations.WorkAnnotationError) as caught:
            self.adopt(items)
        self.assertEqual(caught.exception.code, STALE_CODE)
        self.assertEqual(annotation_commands.materialization(self.db, self.ctx, self.work), before)

    def test_metadata_only_byte_only_both_and_a_link(self) -> None:
        meta_only, both = annotation(id="ann-meta"), annotation(id="ann-both", color="#000001")
        annotation_commands.replace_all(self.db, self.ctx, self.work, [meta_only, both])
        self.current()
        result = self.adopt([both, annotation(id="ann-byte", color="#000002"), _link("ann-link"),
                             {"not": "an annotation"}])
        self.assertEqual((result["adopted"], result["adopted_count"]), (["ann-byte"], 1))
        self.assertGreaterEqual(result["skipped_existing"], 1)
        self.assertGreaterEqual(result["skipped_non_user"], 1)
        self.assertEqual(self.ids(), {"ann-meta", "ann-both", "ann-byte"})

    def test_stale_bytes_are_never_adopted_even_from_an_empty_viewer(self) -> None:
        annotation_commands.replace_all(self.db, self.ctx, self.work, [annotation(id="a")])
        self.assert_stale_refusal([annotation(id="byte")])
        self.assert_stale_refusal([])
        self.assertNotIn("byte", self.ids())
        # Deleted after the bytes were written: the stale bytes still hold it.
        self.current()
        self.send(self.op("DELETE_PDF_ANNOTATION", self.work, annotation(id="a"), 0))
        self.assert_stale_refusal([annotation(id="a")])
        self.assertEqual(self.ids(), set())

    def test_a_known_absent_id_never_comes_back_from_current_bytes(self) -> None:
        annotation_commands.replace_all(self.db, self.ctx, self.work, [annotation(id="ann-a")])
        annotation_commands.replace_all(self.db, self.ctx, self.work, [])
        before = self.current()
        result = self.adopt([annotation(id="ann-a")])
        self.assertEqual((result["adopted"], result["skipped_known_absent"]), ([], 1))
        self.assertEqual((self.ids(), annotation_commands.materialization(self.db, self.ctx, self.work)), (set(), before))

    def test_adoption_advances_only_the_canonical_revision(self) -> None:
        before = self.current()
        self.assertEqual(self.adopt([annotation(id="byte"), _link("skip-me")])["adopted"], ["byte"])
        after = require(annotation_commands.materialization(self.db, self.ctx, self.work))
        self.assertGreater(after["canonical_annotation_set_revision"], before["canonical_annotation_set_revision"])
        self.assertEqual(after["materialized_pdf_annotation_revision"], before["materialized_pdf_annotation_revision"])
        self.assertTrue(after["stale"])
        self.assertEqual(self.ids(), {"byte"})

    def test_an_empty_viewer_on_current_bytes_changes_nothing(self) -> None:
        annotation_commands.replace_all(self.db, self.ctx, self.work, [annotation(id="a")])
        before = self.current()
        self.assertEqual(self.adopt([])["adopted_count"], 0)
        self.assertEqual(annotation_commands.materialization(self.db, self.ctx, self.work), before)

    def test_links_and_replies_are_skipped_and_managed_user_types_adopted(self) -> None:
        links = [
            {"id": "link-type2-flat", "type": 2, "pageIndex": 0, "rect": {"origin": {"x": 20, "y": 20}}},
            {"id": "link-dest", "type": 5, "pageIndex": 0, "dest": [0, {"name": "XYZ"}, 0, 0, 0]},
            {"id": "reply-1", "type": 1, "pageIndex": 0, "contents": "Agreed", "inReplyToId": "ink-1",
             "rect": {"origin": {"x": 10, "y": 10}}},
        ]
        users = [
            {"id": "ink-1", "type": 15, "pageIndex": 0, "inkList": [[[0, 0], [10, 10]]],
             "rect": {"origin": {"x": 0, "y": 0}, "size": {"width": 10, "height": 10}}},
            {"id": "ft-1", "type": 3, "pageIndex": 0, "contents": "Free text",
             "rect": {"origin": {"x": 1, "y": 1}, "size": {"width": 40, "height": 12}}},
            {"id": "stamp-1", "type": 13, "pageIndex": 0, "subtype": "Stamp",
             "rect": {"origin": {"x": 2, "y": 2}, "size": {"width": 40, "height": 40}}},
            {"id": "note-1", "type": "note", "pageIndex": 0, "contents": "A sticky note"},
            {"id": "sticky-1", "type": 1, "pageIndex": 0, "rect": {"origin": {"x": 10, "y": 10}}},
            {"id": "hl-link-label", "type": 9, "pageIndex": 0, "contents": "Link",
             "segmentRects": [{"origin": {"x": 1, "y": 1}, "size": {"width": 2, "height": 2}}]},
        ]
        result = self.adopt(links + users)
        self.assertEqual((sorted(result["adopted"]), result["skipped_non_user"]),
                         (sorted(item["id"] for item in users), len(links)))
        self.assertEqual(self.ids(), {item["id"] for item in users})
