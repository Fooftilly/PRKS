"""The Passage sync family on PostgreSQL (#50).

``CREATE_PASSAGE``, ``SET_PASSAGE_FIELDS`` and ``DELETE_PASSAGE`` through the
ledger: what a capture queued on a device stores, what the server refuses,
and what an operation sent again answers. ``test_sync_ledger`` and
``test_cross_library_sync`` hold the cases every family shares.
"""

from __future__ import annotations

import uuid
from dataclasses import replace
from typing import Any, Optional
from unittest import mock

from backend.domain.annotations import annotation_commands
from backend.domain.entity_ids import generate
from backend.domain.page_labels import commands as page_label_commands
from backend.domain.passages import passages, rules
from backend.storage.objects import StorageObjectError
from tests.pg.test_annotations_materialize import writing
from tests.pg.test_page_labels import ROMAN, pdf
from tests.pg.test_passages import PassageTestCase, marks


class PassageSyncTestCase(PassageTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.env = replace(self.env, storage=self.objects)

    def passage_op(self, operation: str, passage_id: str, payload: dict[str, Any], base: Optional[int] = None) -> dict[str, Any]:
        return self.envelope(operation, passage_id, payload, base, entity_type="passage")

    def payload(self, asset_id: str, first: int = 3, last: Optional[int] = None, **more: Any) -> dict[str, Any]:
        last = first if last is None else last
        return {"asset_id": asset_id, "base_document_version": self.document(asset_id),
                "page_index_start": first, "page_index_end": last, "quote": "page 3", "prefix": "", "suffix": "",
                "title": "", "geometry": marks(*sorted({first, last})), "capture_method": "pdf_text",
                "capture_detail": {}, "annotation_id": None, "corrects_passage_id": None, **more}

    def capture_op(self, asset_id: str, passage_id: Optional[str] = None, **more: Any) -> dict[str, Any]:
        return self.passage_op("CREATE_PASSAGE", passage_id or generate("PS"), self.payload(asset_id, **more))

    def captured(self, asset_id: str, **more: Any) -> str:
        data = self.capture_op(asset_id, **more)
        status, answer = self.send(data)
        self.assertEqual((status, answer), (200, {"passage_id": data["entity_id"], "code": "ACKNOWLEDGED",
                                                  "changed": True, "server_revision": 0,
                                                  "passage": self.passage(data["entity_id"])}))
        return data["entity_id"]

    def ledgered(self) -> int:
        return self.sql("SELECT count(*) AS n FROM prks.sync_operations")[0]["n"]


class CreateTests(PassageSyncTestCase):
    def test_a_queued_capture_stores_what_the_server_derives(self) -> None:
        work_id, asset_id = self.book()
        passage_id = self.captured(asset_id, first=2, last=3, title="  The   turn ")
        made = self.passage(passage_id)
        self.assertEqual((made["work_id"], made["asset_id"], made["source_sha256"], made["source_state"]),
                         (work_id, asset_id, self.ingested(asset_id), "current"))
        self.assertEqual((made["page_label_start"], made["page_label_end"], made["title"], made["revision"]),
                         ("iii", "1", "The turn", 0))

    def test_the_sync_route_reads_the_file_of_the_capture(self) -> None:
        _work_id, asset_id = self.book()
        data = self.capture_op(asset_id)
        status, answer = self.call("POST", "/api/sync/operations", data)
        self.assertEqual((status, answer["code"], answer["changed"]), (200, "ACKNOWLEDGED", True))
        self.assertEqual(self.passage(data["entity_id"])["page_label_start"], "1")

    def test_the_same_operation_and_the_same_id_answer_the_first_capture(self) -> None:
        work_id, asset_id = self.book()
        data = self.capture_op(asset_id)
        first = self.send(data)
        self.assertEqual(self.send(data), first)
        annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id, writing(pdf(7, text="other")))
        again = {**data, "op_id": str(uuid.uuid4()), "payload": {**data["payload"], "quote": "another"}}
        self.assertEqual(self.send(again), (200, {"passage_id": data["entity_id"], "code": "ACKNOWLEDGED",
                                                  "changed": False, "server_revision": 0}))
        self.assertEqual((self.stored(), self.passage(data["entity_id"])["quote"]), (1, "page 3"))

    def test_a_second_operation_for_a_stored_id_converges_at_the_file_limit(self) -> None:
        _work_id, asset_id = self.book()
        made = self.captured(asset_id)
        real, reads = passages.held, []

        def missing_once(*args: Any, **more: Any) -> Any:
            # The other create commits after this lookup and before this one takes the file's row.
            reads.append(args)
            return None if len(reads) == 1 else real(*args, **more)

        with mock.patch.object(rules, "PASSAGES_PER_ASSET_MAX", 1), mock.patch.object(passages, "held", missing_once):
            answer = self.send(self.capture_op(asset_id, made))
        self.assertEqual(answer, (200, {"passage_id": made, "code": "ACKNOWLEDGED", "changed": False,
                                        "server_revision": 0}))
        self.assertEqual(self.stored(), 1)

    def test_a_capture_the_file_cannot_hold_is_refused_and_ledgered(self) -> None:
        work_id, asset_id = self.book()
        made = self.captured(asset_id)
        cases = [
            (self.capture_op("AS-" + "0" * 32), (404, "SOURCE_NOT_FOUND")),
            (self.capture_op(asset_id, first=7), (409, "PAGE_OUT_OF_RANGE")),
            (self.capture_op(asset_id, corrects_passage_id=generate("PS")), (404, "CORRECTED_PASSAGE_NOT_FOUND")),
            (self.capture_op(asset_id, annotation_id="ann-none"), (404, "ANNOTATION_NOT_FOUND")),
        ]
        selected = self.capture_op(asset_id, corrects_passage_id=made)
        cases.append((selected, (409, "SOURCE_CHANGED")))
        for data, (status, code) in cases:
            with self.subTest(code=code):
                if data is selected:
                    annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id,
                                                    writing(pdf(7, text="other")))
                answer = self.send(data)
                self.assertEqual(answer, (status, {"passage_id": data["entity_id"], "code": code}))
                self.assertEqual(self.send(data), answer)
        self.assertEqual((self.stored(), self.ledgered()), (1, 1 + len(cases)))

    def test_a_file_that_cannot_be_opened_refuses_the_capture(self) -> None:
        _work_id, asset_id = self.book()
        data = self.capture_op(asset_id)
        with mock.patch.object(page_label_commands, "of_asset", side_effect=StorageObjectError("gone")):
            self.assertEqual(self.send(data), (409, {"passage_id": data["entity_id"], "code": "SOURCE_UNREADABLE"}))
        self.assertEqual(self.stored(), 0)

    def test_a_payload_that_breaks_a_field_rule_burns_no_operation(self) -> None:
        _work_id, asset_id = self.book()
        good = self.capture_op(asset_id)
        bad: list[dict[str, Any]] = [
            {**good, "entity_id": "PS-1"},
            {**good, "base_revision": 0},
            *({**good, "payload": {**good["payload"], **change}} for change in (
                {"quote": " "}, {"quote": "x" * 10_001}, {"prefix": "x" * 201}, {"title": "x" * 241},
                {"capture_method": "ocr"}, {"capture_detail": {"engine": "x"}}, {"base_document_version": ""},
                {"page_index_end": 2}, {"geometry": marks(4)}, {"asset_id": ""}, {"annotation_id": ""},
                {"geometry": [{"page_index": 3, "rects": [[40, 45, 10 ** 400, 65]]}]},
                {"corrects_passage_id": good["entity_id"]}, {"corrects_passage_id": "PS-1"}, {"work_id": "W-1"},
            )),
            {**good, "payload": {name: value for name, value in good["payload"].items() if name != "suffix"}},
        ]
        for data in bad:
            with self.subTest(data=data):
                status, answer = self.send(data)
                self.assertEqual((status, answer["code"]), (400, "INVALID_BASE_REVISION" if data["base_revision"] == 0
                                                            else "INVALID_ENVELOPE"))
        self.assertEqual((self.stored(), self.ledgered()), (0, 0))

    def test_labels_saved_during_the_capture_are_the_labels_captured(self) -> None:
        _work_id, asset_id = self.book()
        stale = ("0" * 64, self.document(asset_id), 9)
        with mock.patch.object(page_label_commands, "of_asset", side_effect=[
                self.reading(stale)(self.db, self.ctx, self.objects, asset_id),
                page_label_commands.of_asset(self.db, self.ctx, self.objects, asset_id)]) as read:
            _status, answer = self.send(self.capture_op(asset_id))
        self.assertEqual((read.call_count, answer["code"], answer["passage"]["page_label_start"]),
                         (2, "ACKNOWLEDGED", "1"))

    def test_a_file_that_changes_at_every_read_refuses_the_capture_and_keeps_the_operation(self) -> None:
        _work_id, asset_id = self.book()
        data = self.capture_op(asset_id)
        stale = ("0" * 64, self.document(asset_id), 9)
        with mock.patch.object(page_label_commands, "of_asset", self.reading(stale)):
            self.assertEqual(self.send(data), (409, {"passage_id": data["entity_id"], "code": "SOURCE_CHANGED"}))
        self.assertEqual((self.stored(), self.ledgered()), (0, 0))
        self.assertEqual(self.send(data)[1]["code"], "ACKNOWLEDGED")

    def test_new_labels_before_the_capture_arrives_are_the_labels_captured(self) -> None:
        work_id, asset_id = self.book()
        data = self.capture_op(asset_id)
        self.save(work_id, [ROMAN])
        self.assertEqual(self.send(data)[1]["code"], "ACKNOWLEDGED")
        self.assertEqual(self.passage(data["entity_id"])["page_label_start"], "iv")


class EditTests(PassageSyncTestCase):
    def fields(self, passage_id: str, title: str, base: int) -> dict[str, Any]:
        return self.passage_op("SET_PASSAGE_FIELDS", passage_id, {"fields": {"title": title}}, base)

    def test_a_title_edit_advances_the_revision_it_names(self) -> None:
        _work_id, asset_id = self.book()
        passage_id = self.captured(asset_id)
        ack = {"passage_id": passage_id, "code": "ACKNOWLEDGED"}
        self.assertEqual(self.send(self.fields(passage_id, " The  turn ", 0)),
                         (200, {**ack, "changed": True, "server_revision": 1}))
        self.assertEqual(self.send(self.fields(passage_id, "The turn", 0)),
                         (200, {**ack, "changed": False, "server_revision": 1}))
        self.assertEqual(self.send(self.fields(passage_id, "Late", 0)),
                         (409, {"passage_id": passage_id, "code": "REVISION_CONFLICT", "current_revision": 1,
                                "fields": ["title"]}))
        self.assertEqual(self.send(self.fields(passage_id, "Early", 2)),
                         (400, {"passage_id": passage_id, "code": "FUTURE_REVISION", "current_revision": 1}))
        made = self.passage(passage_id)
        self.assertEqual((made["title"], made["revision"]), ("The turn", 1))

    def test_an_edit_of_a_passage_that_is_gone_is_refused(self) -> None:
        missing = generate("PS")
        self.assertEqual(self.send(self.fields(missing, "Late", 0)),
                         (404, {"passage_id": missing, "code": "ENTITY_NOT_FOUND"}))

    def test_an_edit_names_the_title_and_a_revision(self) -> None:
        _work_id, asset_id = self.book()
        passage_id = self.captured(asset_id)
        good = self.fields(passage_id, "Fine", 0)
        for data, code in (
                ({**good, "base_revision": None}, "INVALID_BASE_REVISION"),
                ({**good, "payload": {"fields": {}}}, "INVALID_ENVELOPE"),
                ({**good, "payload": {"fields": {"quote": "other"}}}, "INVALID_ENVELOPE"),
                ({**good, "payload": {"fields": {"title": "x" * 241}}}, "INVALID_ENVELOPE"),
                ({**good, "payload": {"title": "Fine"}}, "INVALID_ENVELOPE")):
            with self.subTest(data=data):
                status, answer = self.send(data)
                self.assertEqual((status, answer["code"]), (400, code))
        self.assertEqual(self.passage(passage_id)["revision"], 0)


class DeleteTests(PassageSyncTestCase):
    def test_a_delete_converges_when_the_passage_is_gone(self) -> None:
        _work_id, asset_id = self.book()
        passage_id = self.captured(asset_id)
        ack = {"passage_id": passage_id, "code": "ACKNOWLEDGED"}
        self.assertEqual(self.send(self.passage_op("DELETE_PASSAGE", passage_id, {})), (200, {**ack, "changed": True}))
        self.assertEqual(self.send(self.passage_op("DELETE_PASSAGE", passage_id, {})), (200, {**ack, "changed": False}))
        self.assertEqual(self.stored(), 0)
        for data, code in ((self.passage_op("DELETE_PASSAGE", passage_id, {}, 0), "INVALID_BASE_REVISION"),
                           (self.passage_op("DELETE_PASSAGE", passage_id, {"asset_id": asset_id}), "INVALID_ENVELOPE")):
            self.assertEqual(self.send(data), (400, {"code": code}))
