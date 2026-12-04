"""The Work wire shapes that mirror a domain registry stay in step with it (#1431)."""

from __future__ import annotations

import unittest

from pydantic import TypeAdapter, ValidationError

from backend.api_contract.works import (
    BulkWorkRequest,
    MetadataFieldValue,
    WorkByteLimitedRevisions,
    WorkMetadataFields,
)
from backend.domain.works import metadata_rules


class WorkMetadataFieldsTests(unittest.TestCase):
    def test_the_state_names_every_small_field_and_the_detail_each_byte_limited_revision(self) -> None:
        fields = WorkMetadataFields.model_fields
        self.assertEqual(set(fields), set(metadata_rules.SYNCED_FIELDS) - metadata_rules.BYTE_LIMITED_FIELDS)
        for name, info in fields.items():
            with self.subTest(field=name):
                self.assertIs(info.annotation, MetadataFieldValue)
                self.assertTrue(info.is_required())
        self.assertEqual(set(WorkByteLimitedRevisions.model_fields), metadata_rules.BYTE_LIMITED_FIELDS)


class BulkWorkRequestTests(unittest.TestCase):
    adapter: TypeAdapter = TypeAdapter(BulkWorkRequest)

    def test_each_action_requires_its_own_field(self) -> None:
        for body in ({"action": "set_status", "work_ids": ["w"], "status": "Planned"},
                     {"action": "move_folder", "work_ids": ["w"], "folder_id": None},
                     {"action": "move_folder", "work_ids": ["w"], "folder_id": "f"},
                     {"action": "add_tags", "work_ids": ["w"], "tag_ids": ["t"]},
                     {"action": "remove_tags", "work_ids": ["w"], "tag_ids": ["t"]}):
            with self.subTest(body=body):
                self.adapter.validate_python(body)
        for body in ({"action": "set_status", "work_ids": ["w"]},
                     {"action": "move_folder", "work_ids": ["w"]},
                     {"action": "add_tags", "work_ids": ["w"]},
                     {"action": "rename", "work_ids": ["w"]}):
            with self.subTest(body=body), self.assertRaises(ValidationError):
                self.adapter.validate_python(body)


if __name__ == "__main__":
    unittest.main()
