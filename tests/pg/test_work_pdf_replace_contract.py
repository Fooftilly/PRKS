"""The side-effect contract of replacing a Work's PDF (#1461): what changes, and what does not.

The Work is the connected one of ``tests/pg/test_work_delete_contract.py``:
it holds a managed PDF with an annotation and extracted text, and every
feature names it. The contract, checked row by row over every table of the
schema:

- the File's row names the new bytes, its annotation set revision advances
  by one, and its bytes hold no annotation (``materialized`` 0, ``stale``);
- the Work's row is touched; the extracted text of the old bytes is removed;
- one ``text.extract`` job for the File, one ``objects.cleanup`` job and one
  cleanup claim per old stored file are added;
- no other row changes: the annotation, the Research Note index, the search
  row, each revision, the ledger and every row of another Work stay;
- the old bytes stay until the cleanup job runs; it then removes them and
  keeps the new bytes and the files of another Work; the text job stores the
  text of the new bytes;
- a replacement that fails before its commit changes no row, and the same
  replacement sent again then applies whole;
- a replacement of a Work that is deleted while its bytes arrive is refused,
  and its new bytes are claimed and removed.
"""

from __future__ import annotations

from typing import Any
from unittest import mock

from backend.domain.annotations import annotation_commands
from backend.domain.objects import replace
from backend.domain.works import work_commands
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageKey
from tests import interaction_evidence, works_fixtures
from tests.narrowing import require
from tests.pg.test_annotations_materialize import writing
from tests.pg.test_search_text import pdf_bytes
from tests.pg.test_work_delete_contract import Connected, DeleteContractTestCase, Rows

NEW_TEXT = "Replacement quokka text"
NEW = pdf_bytes(NEW_TEXT)
_UNCHANGED_OUTSIDE = frozenset({"assets", "works", "derived.asset_text", "jobs", "object_cleanup_claims"})


class ReplaceContractTestCase(DeleteContractTestCase):
    def replace(self, work: str, before: Any = None) -> dict[str, Any]:
        return annotation_commands.replace_pdf(self.db, self.ctx, works_fixtures.objects(self.storage), work,
                                               writing(NEW, before))

    def file_of(self, connected: Connected) -> dict[str, Any]:
        return self.sql("SELECT a.id, a.storage_locator, a.source_locator, a.content_sha256,"
                        " a.canonical_annotation_set_revision AS canonical,"
                        " a.materialized_pdf_annotation_revision AS materialized"
                        " FROM prks.assets a JOIN prks.manifestations m"
                        " ON m.library_id = a.library_id AND m.id = a.manifestation_id"
                        " WHERE m.work_id = %s", (connected.work,))[0]

    def is_stored(self, name: str) -> bool:
        return self.objects().stat(StorageKey(NAMESPACE_ASSET_OBJECTS, name)) is not None

    def assert_contract_of_replace(self, connected: Connected, before: Rows, after: Rows,
                                   old: dict[str, Any], new: dict[str, Any]) -> None:
        file_id = str(old["id"])
        for table in sorted(before):
            removed, added = sorted(before[table] - after[table]), sorted(after[table] - before[table])
            if table not in _UNCHANGED_OUTSIDE:
                self.assertEqual((table, removed, added), (table, [], []))
        for table, named in (("assets", file_id), ("works", connected.work)):
            removed, added = sorted(before[table] - after[table]), sorted(after[table] - before[table])
            self.assertEqual((len(removed), len(added)), (1, 1), table)
            self.assertTrue(named in removed[0] and named in added[0], table)
        self.assertEqual(new["id"], old["id"])
        self.assertNotEqual(new["storage_locator"], old["storage_locator"])
        self.assertNotEqual(new["content_sha256"], old["content_sha256"])
        self.assertEqual((new["canonical"], new["materialized"]), (old["canonical"] + 1, 0))
        text = "derived.asset_text"
        self.assertEqual(sorted(after[text] - before[text]), [])
        self.assertTrue(before[text] - after[text])
        self.assertTrue(all(file_id in row and old["content_sha256"] in row for row in before[text] - after[text]))
        self.assertEqual(sorted(before["jobs"] - after["jobs"]), [])
        jobs = sorted(after["jobs"] - before["jobs"])
        self.assertEqual(sorted(row.split(",")[3] for row in jobs), ["objects.cleanup", "text.extract"])
        self.assertTrue(any("text.extract" in row and file_id in row for row in jobs))
        claims = "object_cleanup_claims"
        self.assertEqual(sorted(before[claims] - after[claims]), [])
        self.assertEqual(len(after[claims] - before[claims]), len(connected.stored))
        self.assertTrue(all(any(name in row for name in connected.stored) for row in after[claims] - before[claims]))


class ReplaceContractTests(ReplaceContractTestCase):
    @interaction_evidence.case(__name__, contract="the_replacement_changes_exactly_the_contracted_rows")
    def test_the_replacement_changes_exactly_the_contracted_rows(self) -> None:
        connected = self.connected()
        kept, _annotation = self.world().annotated_work()
        bystander = require(work_commands.detail(self.db, self.ctx, connected.scene.bystander))
        before, old = self.rows(), self.file_of(connected)
        answer = self.replace(connected.work)
        new = self.file_of(connected)
        self.assertEqual((answer["stale"], answer["content_sha256"]), (True, new["content_sha256"]))
        self.assert_contract_of_replace(connected, before, self.rows(), old, new)
        self.assertEqual(self.stored_now(connected), [True] * len(connected.stored))
        self.assertTrue(self.is_stored(new["storage_locator"]))
        self.assert_consistent("after the replacement", settled=False)
        self.assertEqual(self.failed_jobs(), [])
        self.assertEqual(self.stored_now(connected), [False] * len(connected.stored))
        self.assertTrue(self.is_stored(new["storage_locator"]))
        self.assertEqual(self.stored_files_of(kept), [True])
        after = self.rows()
        self.assertEqual(sum(after["object_cleanup_claims"].values()), 0)
        self.assertEqual(self.sql("SELECT content_sha256, status, text LIKE %s AS holds_the_new_text"
                                  " FROM derived.asset_text WHERE asset_id = %s", (f"%{NEW_TEXT}%", new["id"])),
                         [{"content_sha256": new["content_sha256"], "status": "indexed", "holds_the_new_text": True}])
        for table, rows in after.items():
            if table != "jobs":
                self.assertEqual([row for row in rows if any(name in row for name in connected.stored)], [], table)
        self.assert_consistent("after the jobs", settled=True)
        self.assert_a_rebuild_changes_nothing("after the jobs")
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, connected.scene.bystander)), bystander)

    @interaction_evidence.case(
        __name__, contract="a_replacement_that_fails_before_its_commit_changes_no_row_and_the_retry_applies_whole")
    def test_a_replacement_that_fails_before_its_commit_changes_no_row_and_the_retry_applies_whole(self) -> None:
        connected = self.connected()
        before, old = self.rows(), self.file_of(connected)
        with mock.patch.object(replace.page_labels, "document_replaced", side_effect=RuntimeError("planted")), \
                self.assertRaises(RuntimeError):
            self.replace(connected.work)
        self.assertEqual(self.rows(), before)
        self.assertEqual(self.stored_now(connected), [True] * len(connected.stored))
        self.replace(connected.work)
        self.assert_contract_of_replace(connected, before, self.rows(), old, self.file_of(connected))

    @interaction_evidence.case(
        __name__, contract="a_replacement_of_a_work_deleted_while_its_bytes_arrive_claims_its_new_bytes")
    def test_a_replacement_of_a_work_deleted_while_its_bytes_arrive_claims_its_new_bytes(self) -> None:
        connected = self.connected()
        with self.assertRaises(LookupError):
            self.replace(connected.work, before=lambda: self.acked(self.world().op("DELETE_WORK", connected.work, {})))
        claimed = [str(row["name"]) for row in self.sql("SELECT name FROM prks.object_cleanup_claims")]
        new = sorted(set(claimed) - set(connected.stored))
        self.assertEqual(sorted(set(claimed) & set(connected.stored)), sorted(connected.stored))
        self.assertTrue(new)
        self.assertEqual([self.is_stored(name) for name in new], [True] * len(new))
        self.assertEqual(self.failed_jobs(), [])
        self.assertEqual([self.is_stored(name) for name in (*new, *connected.stored)],
                         [False] * (len(new) + len(connected.stored)))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.object_cleanup_claims"), [{"n": 0}])
        self.assert_consistent("after the jobs", settled=True)


interaction_evidence.expect(__name__, ({"contract": name.removeprefix("test_")}
                                       for name in vars(ReplaceContractTests) if name.startswith("test_")))
