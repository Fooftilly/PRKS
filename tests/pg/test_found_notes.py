"""Notes and highlights of one search with bangs: ``!n`` and ``!h`` (#2332, #2269)."""

from __future__ import annotations

import uuid
from typing import Any
from urllib.parse import quote

from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command
from backend.domain.notes import notes
from backend.domain.search import found_notes, search_commands
from backend.domain.works import work_commands
from tests.pg import test_highlights
from tests.pg.test_highlights import HighlightTestCase, mark
from tests.pg.test_search_fields import SearchFieldsTestCase


class FoundNotesTests(SearchFieldsTestCase):
    def note(self, title: str, text: str) -> str:
        note_id = "N-" + uuid.uuid4().hex.upper()
        library_command(self.db, self.ctx, Capability.EDIT_LIBRARY,
                        lambda scope: notes.create(scope, note_id, {"title": title, "text": text}))
        return note_id

    def file(self, title: str, text: str, **fields: Any) -> str:
        work = self.work(title, **fields)
        work_commands.update_metadata(self.db, self.ctx, work, {"text_content": text})
        return work

    def read(self, search: str) -> dict[str, Any]:
        return found_notes.found_notes(self.db, self.ctx, search)

    def check(self, cases: dict[str, list[str]]) -> None:
        for search, wanted in cases.items():
            with self.subTest(search=search):
                found = self.read(search)
                self.assertEqual([row["id"] for row in found["notes"]], wanted)
                self.assertEqual(found["total"], len(wanted))

    def test_both_kinds_hold_every_word_and_the_newest_comes_first(self) -> None:
        free = self.note("Tides", "The moon\n\npulls the Šea.")
        file = self.file("Shores", "Nothing here\nThe sea and the moon")
        self.file("Sea and moon", "")
        self.check({"sea moon": [file, free], "!n sea moon": [file, free], "!n tides": [free], "!n shores": [],
                    "!n sea !n pulls": [free], "!n \"the moon\"": [file, free], "!n \"moon the\"": [], "...": [], "!n": [], "": []})

    def test_a_row_shows_the_line_with_the_most_words(self) -> None:
        self.note("", "First line\r\nthe moon\r\nThe moon and the SEA")
        (row,) = self.read("!n sea moon")["notes"]
        self.assertEqual((row["kind"], row["title"], row["text"]), ("note", "", "The moon and the SEA"))
        self.note("Only the title says ebb", "Other text")
        self.assertEqual([row["text"] for row in self.read("!n ebb")["notes"]], [""])

    def test_other_parts_of_the_search_limit_the_files_and_leave_free_notes_out(self) -> None:
        file = self.file("Shores", "the gap", author_text="Nagel")
        other = self.file("Depths", "the gap")
        free = self.note("Shores", "the gap")
        self.check({"!n gap": [free, other, file], "!n gap !a nagel": [file], "gap !a nagel": [file], "shores !n gap": [free, file],
                    "!a nagel": [], "!h gap !n gap": []})

    def test_the_answer_ends_after_a_number_and_says_how_many_there_are(self) -> None:
        ids = [self.note(f"Note {number}", "gap") for number in range(3)]
        whole, found_notes.LIMIT = found_notes.LIMIT, 2
        self.addCleanup(setattr, found_notes, "LIMIT", whole)
        found = self.read("gap")
        self.assertEqual(([row["id"] for row in found["notes"]], found["total"]), ([ids[2], ids[1]], 3))

    def test_another_library_has_none_of_them(self) -> None:
        self.note("A", "gap")
        self.file("B", "gap")
        self.assertEqual(self.read("!n gap")["total"], 2)
        self.assertEqual(found_notes.found_notes(self.db, self.other_actor().context, "!n gap"), {"total": 0, "notes": []})


class HighlightBangTests(HighlightTestCase):
    work = test_highlights.HighlightListTests.work
    list = test_highlights.HighlightListTests.list
    ids = test_highlights.HighlightListTests.ids

    def files(self, search: str) -> list[str]:
        return [row["id"] for row in search_commands.search(self.db, self.ctx, q=search, any_mode=True)]

    def test_a_highlight_finds_its_file_by_its_text_and_its_comment(self) -> None:
        first, second = mark(contents="Compare Nagel"), mark(page=4, contents="Nagel too")
        bats = self.work("Bats", first, mark(page=5))
        self.work("Nagel", mark(contents="other"))
        work_commands.update_metadata(self.db, self.ctx, bats, {"author_text": "Thomas"})
        gap = self.work("Gap", second)
        self.assertEqual(sorted(self.files("!h nagel")), sorted([bats, gap]))
        self.assertEqual(self.files("!h nagel !a thomas"), [bats])
        self.assertEqual(self.files("!h \"nagel compare\""), [])
        (row,) = search_commands.search(self.db, self.ctx, q="!h compare")
        self.assertEqual(row["matches"], [{"field": "highlights", "text": None, "alias": None}])
        for search, wanted in {"!h nagel": [first["id"], second["id"]], "nagel": [first["id"], second["id"]],
                               "!h nagel !a thomas": [first["id"]], "nagel !a thomas": [first["id"]],
                               "gap !h nagel": [second["id"]], "!h ...": [], "!a thomas !h nothing": []}.items():
            with self.subTest(search=search):
                self.assertEqual(self.ids("?search=" + quote(search)), wanted)

    def test_a_deleted_highlight_is_not_found(self) -> None:
        item = mark(contents="Nagel")
        work = self.work("Bats", item)
        self.assertEqual(self.files("!h nagel"), [work])
        self.save(work)
        self.assertEqual((self.files("!h nagel"), self.ids("?search=!h%20nagel")), ([], []))

    def test_q_and_search_are_not_mixed(self) -> None:
        self.refused(400, "INVALID_FILTER", "GET", "/api/highlights?q=a&search=b")

    def test_another_library_has_none_of_them(self) -> None:
        self.work("Bats", mark(contents="Nagel"))
        other = self.other_actor().context
        self.assertEqual(search_commands.search(self.db, other, q="!h nagel", any_mode=True), [])
