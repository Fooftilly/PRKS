"""Every create path stores and refuses a new Work's fields by one rule (``backend.domain.works.new_work``).

The paths: the Works create command (``POST /api/works``, BibTeX and RIS
import), the ``CREATE_WORK`` operation and the Processing import.
"""

from __future__ import annotations

import uuid
from typing import Any

from backend.domain.works import work_commands
from tests import works_fixtures
from tests.narrowing import require
from tests.pg.test_processing_queue import QueueTestCase, pdf
from tests.pg.test_works_sync import SyncTestCase, create_payload

_PADDED = {"abstract": "  An abstract  ", "author_text": "  Speaker ", "year": " 2024 ",
           "published_date": " 2024-05 ", "private_notes": "  mine  "}
_STORED = {"abstract": "An abstract", "author_text": "Speaker", "year": "2024", "published_date": "2024-05",
           "private_notes": "mine"}


class NewWorkPathTests(QueueTestCase, SyncTestCase):
    def stored(self, work_id: str) -> dict[str, Any]:
        detail = require(work_commands.detail(self.db, self.ctx, work_id))
        return {name: detail[name] for name in ("title", *_STORED)}

    def by_command(self, title: str, **fields: Any) -> str:
        return works_fixtures.add_work(self.db, self.ctx, self.storage, title, **fields)

    def by_operation(self, title: str, **fields: Any) -> tuple[int, str]:
        work_id = "W-" + uuid.uuid4().hex.upper()
        status, _answer = self.send(self.envelope("CREATE_WORK", work_id, create_payload(title=title, **fields)))
        return status, work_id

    def by_import(self, title: str, **fields: Any) -> str:
        item = self.ready(filename="scan.pdf")
        self.edit(item["id"], item["revision"], {"title": title, **fields})
        return self.import_(item["id"]).work_id

    def test_text_is_stored_stripped_on_every_path(self) -> None:
        expected = {"title": "A talk", **_STORED}
        self.assertEqual(self.stored(self.by_command("  A talk ", **_PADDED)), expected)
        status, work_id = self.by_operation("  A talk ", **_PADDED)
        self.assertEqual(status, 200)
        self.assertEqual(self.stored(work_id), expected)
        self.assertEqual(self.stored(self.by_import("  A talk ", **_PADDED)), expected)

    def test_a_blank_title_is_untitled_or_the_file_name(self) -> None:
        self.assertEqual(self.stored(self.by_command("   "))["title"], "Untitled")
        status, work_id = self.by_operation("   ")
        self.assertEqual((status, self.stored(work_id)["title"]), (200, "Untitled"))
        self.assertEqual(self.stored(self.by_import("   "))["title"], "scan")

    def test_a_value_the_metadata_edit_refuses_is_refused_by_every_path(self) -> None:
        for field, value in (("year", "1" * 51), ("title", "t" * (64 * 1024 + 1)), ("author_text", "a\x00b"),
                             ("private_notes", "p" * (64 * 1024 + 1))):
            with self.subTest(field=field):
                before = (self.count("works"), self.names())
                fields = {"title": "Work", field: value}
                with self.assertRaises(ValueError):
                    works_fixtures.add_work(self.db, self.ctx, self.storage, **fields)
                # An upload that would be refused stores no bytes.
                with self.assertRaises(ValueError):
                    works_fixtures.add_work_with_pdf(self.db, self.ctx, self.storage, "paper.pdf",
                                                     lambda out, label=field: out.write(pdf(label)), **fields)
                self.assertEqual(self.by_operation(**fields)[0], 400)
                item = self.ready()
                with self.assertRaises(ValueError):
                    self.edit(item["id"], item["revision"], fields)
                self.assertEqual(self.count("works"), before[0])
                self.assertEqual(self.names() - before[1], {str(self.row(item["id"])["object_locator"])})

    def test_a_research_note_the_note_edit_refuses_is_refused(self) -> None:
        before = self.count("works")
        for value in ("a\x01b", "a\x00b"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                works_fixtures.add_work(self.db, self.ctx, self.storage, "Work", text_content=value)
        self.assertEqual(self.count("works"), before)
        work_id = works_fixtures.add_work(self.db, self.ctx, self.storage, "Work", text_content="  line\n\tnext  ")
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, work_id))["text_content"],
                         "  line\n\tnext  ")
