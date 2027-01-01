"""The Work merge on PostgreSQL (#1596): its writes, the durable operation, the routes, reads that follow it."""

from __future__ import annotations

import json
import threading
import uuid
from typing import Any, Optional
from unittest import mock

from backend.domain.annotations import annotation_commands
from backend.domain.organization import folder_commands, playlist_commands, playlists, tag_commands
from backend.domain.page_labels import commands as page_label_commands
from backend.domain.people import role_commands
from backend.domain.research import argument_commands
from backend.domain.works import merge, metadata, metadata_rules, note_rules, work_commands
from backend.domain.identity.library_scope import LibraryScope
from backend.storage.objects import LocalFilesystemStorage
from tests import people_fixtures, works_fixtures
from tests.narrowing import require
from tests.pg.test_annotations import HIGHLIGHT
from tests.pg.test_objects_ingest import writer
from tests.pg.test_page_labels import pdf
from tests.pg.test_work_merge_foundations import MergeTestCase
from tests.route_calls import call_route
from tests.request_keys import test_key

_PDF = b"%PDF-1.4\n% merge fixture\n%%EOF\n"


class WorkMergeTestCase(MergeTestCase):
    def work(self, title: str, **fields: Any) -> str:
        return works_fixtures.add_work(self.db, self.ctx, self.storage, title, **fields)

    def preview(self, source: str, target: str) -> dict[str, Any]:
        return work_commands.merge_preview(self.db, self.ctx, source, target)

    def answers(self, preview: dict[str, Any], answer: str = "source") -> dict[str, str]:
        return {name: answer for name in preview["choices"]}

    def merge(self, source: str, target: str, choices: Optional[dict[str, str]] = None,
              plan_token: Optional[str] = None) -> dict[str, Any]:
        preview = self.preview(source, target)
        return work_commands.merge_works(self.db, self.ctx, source, target,
                                         plan_token or preview["plan_token"],
                                         self.answers(preview) if choices is None else choices, test_key("POST /api/works/{work_id}/merge"))

    def merge_refused(self, source: str, target: str, choices: Optional[dict[str, str]] = None,
                      plan_token: Optional[str] = None) -> tuple[int, dict[str, Any]]:
        with self.assertRaises(merge.MergeRefused) as caught:
            self.merge(source, target, choices, plan_token)
        return caught.exception.status, caught.exception.result

    def merge_op(self, source: str, target: str, choices: Optional[dict[str, str]] = None,
                 plan_token: Optional[str] = None) -> dict[str, Any]:
        preview = self.preview(source, target)
        return self.envelope("MERGE_WORKS", source, {
            "target_work_id": target, "plan_token": plan_token or preview["plan_token"],
            "choices": self.answers(preview) if choices is None else choices})

    def cited(self, *rows: tuple[str, str]) -> list[dict[str, Any]]:
        """Work-level citations, ``(work, pages)`` in list order."""
        return [{"work_id": work_id, "manifestation_id": None, "pages": pages} for work_id, pages in rows]

    def acting(self, ctx: Any) -> Any:
        from tests import acting_context

        return acting_context.acting_as(ctx)

    def primary(self, work_id: str) -> str:
        return str(self.sql("SELECT primary_manifestation_id AS m FROM prks.works WHERE id = %s",
                            (work_id,))[0]["m"])

    def rows(self, table: str, column: str, work_id: str) -> list[dict[str, Any]]:
        return self.sql(f"SELECT * FROM prks.{table} WHERE {column} = %s", (work_id,))

    def revision(self, scope_type: str, scope_id: str) -> int:
        found = self.sql("SELECT revision FROM prks.entity_revisions WHERE scope_type = %s AND scope_id = %s",
                         (scope_type, scope_id))
        return int(found[0]["revision"]) if found else 0


class MergeWritesTests(WorkMergeTestCase):
    def test_everything_the_source_owns_belongs_to_the_target_and_nothing_cascades_away(self) -> None:
        source = works_fixtures.add_work_with_pdf(self.db, self.ctx, self.storage, "s.pdf", writer(pdf(2)),
                                                  title="Source")
        target = self.work("Target")
        annotation_commands.save(self.db, self.ctx, source, json.dumps([HIGHLIGHT]), base_set_revision=0)
        objects = LocalFilesystemStorage.for_config(self.storage)
        seen = page_label_commands.read(self.db, self.ctx, objects, source)
        page_label_commands.save(self.db, self.ctx, objects, source, {
            "base_revision": seen["revision"], "base_document_version": seen["document_version"],
            "ranges": [{"page_index": 0, "style": "roman_lower", "prefix": "", "first_number": 1}]})
        labels = self.sql("SELECT * FROM prks.asset_page_labels")
        self.assertEqual(len(labels), 1)
        work_level = argument_commands.create(self.db, self.ctx, name="Cites", kind="argument",
                                              sources=[{"work_id": source, "pages": "4"}])["id"]
        extra = self.add_manifestation(source)
        shared, only = (tag_commands.create(self.db, self.ctx, name)["id"] for name in ("Shared", "Only"))
        for work_id, tag in ((source, shared), (target, shared), (source, only)):
            tag_commands.tag_work(self.db, self.ctx, work_id, tag)
        moved, same = (people_fixtures.add_person(self.db, self.ctx, n, "Person") for n in ("Moved", "Same"))
        role_commands.add(self.db, self.ctx, moved, source, "Editor")
        role_commands.add(self.db, self.ctx, same, source, "Author")
        role_commands.add(self.db, self.ctx, same, target, "Author")
        folder = folder_commands.create(self.db, self.ctx, "Reading")
        folder_commands.move_work(self.db, self.ctx, source, folder)
        playlist = playlist_commands.create(self.db, self.ctx, "Queue")
        playlist_commands.add_item(self.db, self.ctx, playlist, source)
        work_commands.update_metadata(self.db, self.ctx, source, {"text_content": "Source research",
                                                                  "private_notes": "Source private"})
        work_commands.update_metadata(self.db, self.ctx, target, {"private_notes": "Target private"})
        pinned = argument_commands.create(self.db, self.ctx, name="Pins", kind="argument",
                                          sources=[{"work_id": source, "manifestation_id": extra,
                                                    "pages": ""}])["id"]
        other = self.work("Other")
        low, high = sorted((source, other))
        self.sql("INSERT INTO prks.duplicate_decisions (library_id, entity_type, low_id, high_id, decision)"
                 " VALUES (%s, 'work', %s, %s, 'not_duplicate')", (self.actor.library_id, low, high))
        counts = {table: len(self.sql(f"SELECT 1 FROM prks.{table}"))
                  for table in ("manifestations", "assets", "annotations", "playlist_items")}

        preview = self.preview(source, target)
        self.assertIn("note:private", preview["choices"])
        merged = work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                           {**self.answers(preview), "note:private": "both"}, test_key("POST /api/works/{work_id}/merge"))

        self.assertEqual((merged["work_id"], merged["target_work_id"], merged["manifestations_moved"]),
                         (source, target, 2))
        self.assertEqual(self.rows("works", "id", source), [])
        self.assertEqual(self.sql("SELECT state, target_work_id FROM prks.sync_work_lifecycle WHERE work_id = %s",
                                  (source,)), [{"state": "merged", "target_work_id": target}])
        for table in ("manifestations", "assets", "annotations", "work_tags", "roles", "folder_files",
                      "playlist_items", "argument_sources", "work_notes"):
            with self.subTest(table=table):
                self.assertEqual(self.rows(table, "work_id", source), [])
        for table, count in counts.items():
            with self.subTest(table=table):
                self.assertEqual(len(self.sql(f"SELECT 1 FROM prks.{table}")), count)
        self.assertEqual(len(self.rows("manifestations", "work_id", target)), 3)
        self.assertEqual(len(self.rows("annotations", "work_id", target)), 1)
        # The mapping, the file's own labels and the write-back state follow the Asset.
        self.assertEqual(self.sql("SELECT * FROM prks.asset_page_labels"), labels)
        self.assertEqual(self.rows("assets", "work_id", target)[0]["id"], labels[0]["asset_id"])
        self.assertEqual({row["tag_id"] for row in self.rows("work_tags", "work_id", target)}, {shared, only})
        self.assertEqual({(row["person_id"], row["role_type"]) for row in self.rows("roles", "work_id", target)},
                         {(moved, "Editor"), (same, "Author")})
        self.assertEqual(self.rows("folder_files", "work_id", target)[0]["folder_id"], folder)
        self.assertEqual(self.rows("playlist_items", "work_id", target)[0]["playlist_id"], playlist)
        detail = require(work_commands.detail(self.db, self.ctx, target))
        self.assertEqual(detail["text_content"], "Source research")
        self.assertEqual(detail["private_notes"], "Target private" + merge.NOTE_SEPARATOR + "Source private")
        cited = {row["argument_id"]: row for row in self.rows("argument_sources", "work_id", target)}
        self.assertEqual(set(cited), {work_level, pinned})
        self.assertEqual(cited[pinned]["manifestation_id"], extra)
        self.assertEqual(self.sql("SELECT 1 FROM prks.duplicate_decisions"), [])

    def test_a_merge_without_an_answer_for_each_difference_is_refused_and_changes_nothing(self) -> None:
        source, target = self.work("S"), self.work("T")
        work_commands.update_metadata(self.db, self.ctx, source, {"status": "Completed"})
        before = self.snapshot()
        status, result = self.merge_refused(source, target, choices={})
        self.assertEqual((status, result["code"], result["choices"]), (400, "MERGE_CHOICE_REQUIRED", ["status"]))
        self.assertEqual(self.snapshot(), before)
        self.merge(source, target, {"status": "source"})
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, target))["status"], "Completed")

    def test_the_target_wins_unless_the_user_picks_the_source(self) -> None:
        source = self.work("S", author_text="Source, A.")
        target = self.work("T", author_text="Target, B.")
        work_commands.update_metadata(self.db, self.ctx, source, {"text_content": "S note", "status": "Paused"})
        work_commands.update_metadata(self.db, self.ctx, target, {"text_content": "T note"})
        self.merge(source, target, {"status": "target", "author_text": "target", "note:research": "target"})
        detail = require(work_commands.detail(self.db, self.ctx, target))
        self.assertEqual((detail["status"], detail["author_text"], detail["text_content"]),
                         ("Not Started", "Target, B.", "T note"))

    def test_what_two_people_allowed_is_a_choice_and_one_answer_is_kept(self) -> None:
        for own, choices, kept in (("", {}, "Ask first"), ("Yes", {"quote_permission": "source"}, "Ask first"),
                                   ("Yes", {"quote_permission": "target"}, "Yes")):
            with self.subTest(own=own, choices=choices):
                source, target = self.work("S"), self.work("T")
                work_commands.update_metadata(self.db, self.ctx, source, {"quote_permission": "Ask first"})
                work_commands.update_metadata(self.db, self.ctx, target, {"quote_permission": own})
                if choices:
                    self.assertEqual(self.merge_refused(source, target, choices={})[1]["choices"], ["quote_permission"])
                self.merge(source, target, choices)
                self.assertEqual(require(work_commands.detail(self.db, self.ctx, target))["quote_permission"], kept)

    def test_a_paper_copy_with_details_is_kept_and_two_different_ones_need_a_choice(self) -> None:
        shelf = {"copy_kind": "paper", "copy_place": "Home, shelf 3", "borrowed_until": "2027-01-20"}
        own = {"copy_kind": "paper", "copy_place": "Office", "borrowed_until": ""}
        bare = {"copy_kind": "paper", "copy_place": "", "borrowed_until": ""}
        none = {"copy_kind": "", "copy_place": "", "borrowed_until": ""}
        for theirs, ours, answer, kept in (
                (shelf, none, None, shelf), (none, own, None, own), (none, none, None, none), (own, own, None, own),
                (shelf, bare, None, shelf), (bare, own, None, own), (bare, none, None, bare),
                (shelf, own, "source", shelf), (shelf, own, "target", own)):
            with self.subTest(source=theirs, target=ours, answer=answer):
                source, target = self.work("S"), self.work("T")
                work_commands.update_metadata(self.db, self.ctx, source, theirs)
                work_commands.update_metadata(self.db, self.ctx, target, ours)
                preview = self.preview(source, target)
                self.assertEqual(preview["choices"], ["paper"] if answer else [])
                if answer:
                    details = {side: {name: copy[name] for name in ("copy_place", "borrowed_until")}
                               for side, copy in (("source", theirs), ("target", ours))}
                    self.assertEqual(preview["paper"], details)
                    _, result = self.merge_refused(source, target, choices={})
                    self.assertEqual((result["code"], result["choices"]), ("MERGE_CHOICE_REQUIRED", ["paper"]))
                self.merge(source, target, {"paper": answer} if answer else {})
                detail = require(work_commands.detail(self.db, self.ctx, target))
                self.assertEqual({name: detail[name] for name in kept}, kept)

    def test_a_paper_copy_changed_after_the_preview_needs_a_new_preview(self) -> None:
        source, target = self.work("S"), self.work("T")
        for work_id, place in ((source, "Home"), (target, "Office")):
            work_commands.update_metadata(self.db, self.ctx, work_id, {"copy_kind": "paper", "copy_place": place})
        stale = self.preview(source, target)["plan_token"]
        work_commands.update_metadata(self.db, self.ctx, source, {"copy_place": "Attic"})
        status, result = self.merge_refused(source, target, choices={"paper": "target"}, plan_token=stale)
        self.assertEqual((status, result["code"]), (409, "MERGE_PLAN_CHANGED"))

    def test_a_plan_that_changed_since_the_preview_is_refused_with_the_new_token(self) -> None:
        source, target = self.work("S"), self.work("T")
        stale = self.preview(source, target)["plan_token"]
        tag_commands.tag_work(self.db, self.ctx, source, tag_commands.create(self.db, self.ctx, "Late")["id"])
        before = self.snapshot()
        status, result = self.merge_refused(source, target, plan_token=stale)
        self.assertEqual((status, result["code"]), (409, "MERGE_PLAN_CHANGED"))
        self.assertEqual(result["plan_token"], self.preview(source, target)["plan_token"])
        self.assertEqual(self.snapshot(), before)

    def test_an_open_between_preview_and_merge_does_not_change_the_plan(self) -> None:
        source, target = self.work("S"), self.work("T")
        token = self.preview(source, target)["plan_token"]
        work_commands.mark_opened(self.db, self.ctx, source)
        self.merge(source, target, plan_token=token)
        self.assertIsNotNone(require(work_commands.detail(self.db, self.ctx, target))["last_opened_at"])

    def test_a_target_value_a_moved_version_will_show_needs_a_new_preview(self) -> None:
        for field, target_title, target_fields, edit in (
                ("abstract", "S", {"abstract": "A"}, {"abstract": "B"}),
                ("title", "T", {}, {"title": "Renamed"})):
            with self.subTest(field=field):
                source, target = self.work("S"), self.work(target_title, **target_fields)
                stale = self.preview(source, target)
                self.assertEqual(len(stale["versions"]["frozen"] + stale["versions"]["shows_target"]), 1)
                work_commands.update_metadata(self.db, self.ctx, target, edit)
                before = self.snapshot()
                status, result = self.merge_refused(source, target, plan_token=stale["plan_token"])
                self.assertEqual((status, result["code"]), (409, "MERGE_PLAN_CHANGED"))
                self.assertEqual(self.snapshot(), before)

    def test_a_moved_version_keeps_its_inherited_value_unless_the_user_lets_it_inherit_the_targets(self) -> None:
        source, target = self.work("Source title"), self.work("Target title")
        kept, inherits = sorted((self.primary(source), self.add_manifestation(source)))
        preview = self.preview(source, target)
        frozen = {entry["manifestation_id"]: entry for entry in preview["versions"]["frozen"]}
        self.assertEqual({mid: (e["value"], e["target_value"]) for mid, e in frozen.items()},
                         {kept: ("Source title", "Target title"), inherits: ("Source title", "Target title")})
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {frozen[inherits]["choice"]: "target"}, test_key("POST /api/works/{work_id}/merge"))
        titles = {row["id"]: row["title"] for row in self.rows("manifestations", "work_id", target)}
        self.assertEqual((titles[kept], titles[inherits]), ("Source title", None))
        self.assertEqual(self.revision(merge.MANIFESTATION_FIELD_SCOPE_TYPE, json.dumps([inherits, "title"],
                                                                                         separators=(",", ":"))), 0)

    def test_a_citation_added_after_the_preview_needs_a_new_preview(self) -> None:
        source, target = self.work("S"), self.work("T")
        argument = argument_commands.create(self.db, self.ctx, name="Cites", kind="argument",
                                            sources=self.cited((source, "1")))["id"]
        stale = self.preview(source, target)["plan_token"]
        argument_commands.replace_sources(self.db, self.ctx, argument, self.cited((source, "1"), (source, "2")))
        before = self.snapshot()
        status, result = self.merge_refused(source, target, plan_token=stale)
        self.assertEqual((status, result["code"]), (409, "MERGE_PLAN_CHANGED"))
        self.assertEqual(self.snapshot(), before)

    def test_a_collapsed_citation_keeps_the_earlier_position_and_the_list_stays_contiguous(self) -> None:
        source, target, other, third = self.work("S"), self.work("T"), self.work("O"), self.work("3")
        source_first = argument_commands.create(self.db, self.ctx, name="Source first", kind="argument", sources=self.cited(
            (source, "4"), (other, ""), (target, "4"), (third, "")))["id"]
        target_first = argument_commands.create(self.db, self.ctx, name="Target first", kind="argument", sources=self.cited(
            (target, "4"), (other, ""), (source, "4"), (third, "")))["id"]
        self.merge(source, target)
        for argument in (source_first, target_first):
            with self.subTest(argument=argument):
                listed = [(row["order_index"], row["work_id"], row["pages"]) for row in self.sql(
                    "SELECT order_index, work_id, pages FROM prks.argument_sources WHERE argument_id = %s"
                    " ORDER BY order_index", (argument,))]
                self.assertEqual(listed, [(0, target, "4"), (1, other, ""), (2, third, "")])

    def test_every_deferred_table_is_refused_until_it_exists(self) -> None:
        # A credit collision needs manifestation_credit_overrides (#60 Slice K).
        self.assertEqual({deferred.table for deferred in merge.DEFERRED}, {"manifestation_credit_overrides"})
        source, target = self.work("S"), self.work("T")
        person = people_fixtures.add_person(self.db, self.ctx, "Two", "Spellings")
        role_commands.add(self.db, self.ctx, person, source, "Author", "One spelling")
        role_commands.add(self.db, self.ctx, person, target, "Author", "Another spelling")
        preview = self.preview(source, target)
        self.assertEqual(len(preview["blocked"]), 1)
        self.assertEqual(preview["roles"]["collisions"][0]["source_credit"], "One spelling")
        before = self.snapshot()
        status, result = self.merge_refused(source, target)
        self.assertEqual((status, result["code"]), (409, "MERGE_BLOCKED"))
        self.assertEqual(self.snapshot(), before)

    def test_the_merge_removes_the_sources_thumbnails_after_it_commits(self) -> None:
        import os
        import shutil
        import tempfile

        from backend.media.derived_caches import prks_thumb_cache_stem

        thumbs = tempfile.mkdtemp(prefix="prks-thumbs-")
        self.addCleanup(shutil.rmtree, thumbs, True)
        source, target = self.work("S"), self.work("T")
        paths = {}
        for work_id in (source, target):
            paths[work_id] = os.path.join(thumbs, f"{prks_thumb_cache_stem(work_id, 1)}.webp")
            with open(paths[work_id], "wb") as handle:
                handle.write(b"t")
        token = self.preview(source, target)["plan_token"]
        with mock.patch("backend.media.derived_caches.prks_delete_pdf_thumbnails_for_work_id",
                        side_effect=OSError("forced")), self.assertLogs("prks.server", "WARNING") as logged:
            other, kept = self.work("O"), self.work("K")
            work_commands.merge_works(self.db, self.ctx, other, kept, self.preview(other, kept)["plan_token"], {},
                                      test_key("POST /api/works/{work_id}/merge"), thumbs_dir=thumbs)
        self.assertEqual(self.rows("works", "id", other), [], "a failed cleanup never undoes the merge")
        self.assertIn("work_merge_thumbnails_cleanup_failed error_type=OSError", "\n".join(logged.output))
        work_commands.merge_works(self.db, self.ctx, source, target, token, {}, test_key("POST /api/works/{work_id}/merge"), thumbs_dir=thumbs)
        self.assertFalse(os.path.exists(paths[source]))
        self.assertTrue(os.path.exists(paths[target]))

    def test_the_preview_carries_both_whole_notes_beyond_the_excerpt(self) -> None:
        source, target = self.work("S"), self.work("T")
        prefix = "p" * 200
        work_commands.update_metadata(self.db, self.ctx, source, {"private_notes": prefix + " kept by the source"})
        work_commands.update_metadata(self.db, self.ctx, target, {"private_notes": prefix + " kept by the target"})
        note = self.preview(source, target)["notes"]["private"]
        self.assertEqual(note["source"]["excerpt"], note["target"]["excerpt"])
        self.assertEqual((note["source"]["text"], note["target"]["text"]),
                         (prefix + " kept by the source", prefix + " kept by the target"))
        self.assertEqual(note["source"]["chars"], len(prefix + " kept by the source"))

    def test_joined_notes_over_the_limit_are_refused_before_any_write(self) -> None:
        source, target = self.work("S"), self.work("T")
        half = "x" * (note_rules.MAX_PRIVATE_NOTE_UTF8_BYTES // 2)
        work_commands.update_metadata(self.db, self.ctx, source, {"private_notes": half})
        work_commands.update_metadata(self.db, self.ctx, target, {"private_notes": half + "y"})
        before = self.snapshot()
        status, result = self.merge_refused(source, target, {"note:private": "both"})
        self.assertEqual((status, result["code"], result["note"]), (400, "MERGE_NOTE_TOO_LONG", "private"))
        self.assertEqual(self.snapshot(), before)

    def summarized(self, title: str, text: str) -> str:
        work = self.work(title)
        work_commands.update_metadata(self.db, self.ctx, work, {"my_summary": text})
        return work

    def test_two_summaries_are_joined_and_an_equal_one_is_kept_once(self) -> None:
        for source_text, target_text, merged in (("Two", "One", "One\n\nTwo"), ("Same", "Same", "Same"),
                                                 ("Two", "", "Two"), ("", "One", "One")):
            with self.subTest(merged=merged):
                source, target = self.summarized("S", source_text), self.summarized("T", target_text)
                self.merge(source, target)
                self.assertEqual(self.sql("SELECT my_summary FROM prks.works WHERE id = %s", (target,)), [{"my_summary": merged}])

    def test_joined_summaries_over_the_limit_are_refused_before_any_write(self) -> None:
        half = "x" * (metadata_rules.MAX_SUMMARY_UTF8_BYTES // 2)
        source, target = self.summarized("S", half), self.summarized("T", half + "y")
        before = self.snapshot()
        status, result = self.merge_refused(source, target)
        self.assertEqual((status, result["code"]), (400, "MERGE_SUMMARY_TOO_LONG"))
        self.assertEqual(self.snapshot(), before)

    def test_the_target_scopes_advance_and_the_source_scopes_are_tombstoned(self) -> None:
        source, target = self.work("Source title"), self.work("Target title")
        tag = tag_commands.create(self.db, self.ctx, "Moved")["id"]
        tag_commands.tag_work(self.db, self.ctx, source, tag)
        person = people_fixtures.add_person(self.db, self.ctx, "Ed", "Itor")
        role_commands.add(self.db, self.ctx, person, source, "Editor")
        work_commands.update_metadata(self.db, self.ctx, source, {"text_content": "Moved note"})
        primary = str(self.sql("SELECT primary_manifestation_id AS m FROM prks.works WHERE id = %s",
                               (source,))[0]["m"])
        source_scopes = {(row["scope_type"], row["scope_id"]): row["revision"] for row in self.sql(
            "SELECT scope_type, scope_id, revision FROM prks.entity_revisions WHERE scope_id = %s"
            " OR scope_id LIKE %s", (source, f'["{source}"%'))}
        self.merge(source, target)
        self.assertEqual(self.revision("work-tag", json.dumps([target, tag], separators=(",", ":"))), 1)
        self.assertEqual(self.revision("work-person-role",
                                       json.dumps([target, person, "Editor"], separators=(",", ":"))), 1)
        self.assertEqual(self.revision("work-research-note", target), 1)
        # The moved Version keeps the title it showed.
        self.assertEqual(self.sql("SELECT title FROM prks.manifestations WHERE id = %s", (primary,))[0]["title"],
                         "Source title")
        self.assertEqual(self.revision("manifestation-field", json.dumps([primary, "title"], separators=(",", ":"))), 1)
        for (scope_type, scope_id), before in source_scopes.items():
            with self.subTest(scope=(scope_type, scope_id)):
                self.assertGreater(self.revision(scope_type, scope_id), before)
        self.assertEqual(self.revision(metadata.SCOPE_TYPE, metadata.scope_id(source, "status")), 1)

    def test_a_chain_of_merges_flattens_to_the_last_target(self) -> None:
        first, second, third = self.work("A"), self.work("B"), self.work("C")
        self.merge(first, second)
        self.merge(second, third)
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, first, follow=True))["id"], third)

    def test_another_librarys_work_is_never_merged(self) -> None:
        def stored(work: str) -> dict[str, Any]:
            return self.sql("SELECT my_summary, copy_kind, copy_place, borrowed_until FROM prks.works WHERE id = %s", (work,))[0]

        my_copy = {"copy_kind": "paper", "copy_place": "My shelf", "borrowed_until": "2027-01-20"}
        their_copy = {"copy_kind": "paper", "copy_place": "Their shelf", "borrowed_until": "2027-02-03"}
        mine = self.summarized("Mine", "My words")
        work_commands.update_metadata(self.db, self.ctx, mine, my_copy)
        other = self.other_actor()
        with self.acting(other.context):
            theirs = self.summarized("Theirs", "Their words")
            work_commands.update_metadata(self.db, other.context, theirs, their_copy)
        for source, target in ((mine, theirs), (theirs, mine)):
            with self.subTest(source=source):
                with self.assertRaises(merge.MergeRefused) as caught:
                    self.preview(source, target)
                self.assertEqual((caught.exception.status, caught.exception.result["work_id"]), (404, theirs))
                with self.assertRaises(merge.MergeRefused) as caught:
                    work_commands.merge_works(self.db, self.ctx, source, target, "0" * 64, {"paper": "source"},
                                              test_key("POST /api/works/{work_id}/merge"))
                self.assertEqual(caught.exception.status, 404)
        self.assertEqual((stored(mine), stored(theirs)),
                         ({"my_summary": "My words", **my_copy}, {"my_summary": "Their words", **their_copy}))


class ReadsFollowTests(WorkMergeTestCase):
    def test_the_merged_away_id_reads_as_the_target(self) -> None:
        source, target = self.work("Source"), self.work("Target")
        self.merge(source, target)
        self.assertIsNone(work_commands.detail(self.db, self.ctx, source))
        followed = require(work_commands.detail(self.db, self.ctx, source, follow=True))
        self.assertEqual((followed["id"], followed["merged_from"]), (target, source))
        self.assertNotIn("merged_from", require(work_commands.detail(self.db, self.ctx, target, follow=True)))
        # The revision reads do not follow: a base there belongs to the source.
        self.assertIsNone(work_commands.metadata_state(self.db, self.ctx, source))

    def test_a_wiki_link_to_the_merged_away_id_links_the_target(self) -> None:
        source, target, citing = self.work("Source"), self.work("Target title"), self.work("Citing")
        work_commands.update_metadata(self.db, self.ctx, citing, {"text_content": f"See [[{source}]]."})
        self.merge(source, target)
        html = require(work_commands.detail(self.db, self.ctx, citing))["html_content"]
        self.assertIn(target, html)
        self.assertIn("Target title", html)

    def test_a_merged_away_id_names_its_target_before_a_work_titled_with_it(self) -> None:
        source, target = self.work("Source"), self.work("Target title")
        self.work(source)  # an older-looking rival: its title is the source's id
        self.sql("UPDATE prks.works SET created_at = '2000-01-01' WHERE title = %s", (source,))
        citing = self.work("Citing")
        work_commands.update_metadata(self.db, self.ctx, citing, {"text_content": f"See [[{source}]]."})
        self.merge(source, target)
        html = require(work_commands.detail(self.db, self.ctx, citing))["html_content"]
        self.assertIn(target, html)
        self.assertIn("Target title", html)

    def test_another_library_never_follows_this_librarys_merge(self) -> None:
        source, target = self.work("Source"), self.work("Target title")
        self.merge(source, target)
        other = self.other_actor()
        with self.acting(other.context):
            citing = self.work("Citing")
            work_commands.update_metadata(self.db, self.ctx, citing, {"text_content": f"See [[{source}]]."})
            self.assertIsNone(work_commands.detail(self.db, self.ctx, source, follow=True))
            html = require(work_commands.detail(self.db, self.ctx, citing))["html_content"]
        self.assertNotIn(target, html)
        self.assertNotIn("Target title", html)


class SyncTests(WorkMergeTestCase):
    def test_the_merge_operation_applies_once_and_replays(self) -> None:
        source, target = self.work("S"), self.work("T")
        data = self.merge_op(source, target)
        status, result = self.send(data)
        self.assertEqual((status, result["code"], result["target_work_id"]), (200, "ACKNOWLEDGED", target))
        self.assertEqual(self.send(data), (status, result))
        self.assertEqual(self.rows("works", "id", source), [])

    def test_pending_operations_naming_the_source_are_refused_after_a_merge(self) -> None:
        source, target = self.work("S"), self.work("T")
        self.merge(source, target)
        expected = (409, {"code": "WORK_MERGED", "work_id": source, "target_work_id": target})
        self.assertEqual(self.send(self.title_op(source, "Stale", 0)), expected)
        self.assertEqual(self.send(self.envelope("SET_WORK_PRIVATE_NOTE", source, {"text": "x"}, 0)), expected)
        self.assertEqual(require(work_commands.detail(self.db, self.ctx, target))["title"], "T")

    def test_a_merge_naming_a_merged_away_work_is_refused_and_ledgered(self) -> None:
        source, target, gone = self.work("S"), self.work("T"), self.work("G")
        data = self.merge_op(source, gone)
        self.merge(gone, target)
        expected = (409, {"code": "WORK_MERGED", "work_id": gone, "target_work_id": target})
        self.assertEqual(self.send(data), expected)
        self.assertEqual(self.send(data), expected)
        self.assertEqual(self.ledger()[-1]["status"], "WORK_MERGED")

    def test_a_refused_merge_is_terminal_and_changes_nothing(self) -> None:
        source, target = self.work("S"), self.work("T")
        before = self.snapshot()
        status, result = self.send(self.merge_op(source, target, plan_token="0" * 64))
        self.assertEqual((status, result["code"]), (409, "MERGE_PLAN_CHANGED"))
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.ledger()[-1]["status"], "MERGE_PLAN_CHANGED")

    def test_a_malformed_merge_is_refused_before_the_ledger(self) -> None:
        source, target = self.work("S"), self.work("T")
        good = self.merge_op(source, target)["payload"]
        for payload, base in (({**good, "target_work_id": source}, None), ({**good, "plan_token": "x"}, None),
                              ({**good, "choices": {"title": "source"}}, None),
                              ({**good, "choices": {"status": "both"}}, None),
                              ({"target_work_id": target}, None), (good, 0)):
            with self.subTest(payload=payload, base=base):
                status, result = self.send(self.envelope("MERGE_WORKS", source, payload, base))
                self.assertEqual(status, 400)
                self.assertIn(result["code"], ("INVALID_ENVELOPE", "INVALID_BASE_REVISION"))
        self.assertEqual(self.ledger(), [])


class ConcurrencyTests(WorkMergeTestCase):
    def test_crossed_merges_queue_and_one_is_refused_without_a_deadlock(self) -> None:
        first, second = self.work("A"), self.work("B")
        ops = [self.merge_op(first, second), self.merge_op(second, first)]
        results: list[tuple[int, dict[str, Any]]] = []
        barrier = threading.Barrier(2)

        def send(data: dict[str, Any]) -> None:
            barrier.wait(10)
            results.append(self.send(data))

        threads = [threading.Thread(target=send, args=(data,)) for data in ops]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(60)
        self.assertEqual(sorted(status for status, _ in results), [200, 409], results)
        refused = next(result for status, result in results if status == 409)
        self.assertEqual(refused["code"], "WORK_MERGED")
        self.assertEqual(len(self.sql("SELECT id FROM prks.works WHERE id = ANY(%s)", ([first, second],))), 1)

    def test_an_operation_on_the_source_waits_for_the_merge_and_is_refused(self) -> None:
        source, target = self.work("S"), self.work("T")
        tag = tag_commands.create(self.db, self.ctx, "Late")["id"]
        entered, release = threading.Event(), threading.Event()
        write = merge._write

        def held(scope: LibraryScope, plan: merge.MergePlan, outcome: merge.Outcome) -> None:
            entered.set()
            release.wait(30)
            write(scope, plan, outcome)

        results: dict[str, tuple[int, dict[str, Any]]] = {}
        data = self.merge_op(source, target)
        with mock.patch.object(merge, "_write", held):
            merging = threading.Thread(target=lambda: results.__setitem__("merge", self.send(data)))
            merging.start()
            self.assertTrue(entered.wait(30))
            tagging = threading.Thread(target=lambda: results.__setitem__(
                "tag", self.send(self.envelope("ADD_WORK_TAG", source, {"tag_id": tag}, 0))))
            tagging.start()
            try:
                self.wait_for_lock_waiter()
            finally:
                release.set()
                merging.join(60)
                tagging.join(60)
        self.assertEqual(results["merge"][0], 200, results)
        self.assertEqual(results["tag"], (409, {"code": "WORK_MERGED", "work_id": source, "target_work_id": target}))
        self.assertEqual(self.sql("SELECT * FROM prks.work_tags"), [])

    def test_two_merges_with_playlists_in_opposite_order_never_deadlock(self) -> None:
        from backend.db import database

        first, second = (playlist_commands.create(self.db, self.ctx, name) for name in ("First", "Second"))
        pairs = [(self.work("S1"), self.work("T1")), (self.work("S2"), self.work("T2"))]
        for (source, target), (source_list, target_list) in zip(pairs, ((first, second), (second, first))):
            playlist_commands.add_item(self.db, self.ctx, source_list, source)
            playlist_commands.add_item(self.db, self.ctx, target_list, target)
        ops = [self.merge_op(source, target) for source, target in pairs]
        refusals: list[str] = []
        retryable = database.is_retryable
        paused, resume = threading.Event(), threading.Event()
        release = playlists.release_work

        def noted(exc: Exception) -> bool:
            refusals.append(str(getattr(exc, "sqlstate", "")))
            return retryable(exc)

        def holding(scope: LibraryScope, work_id: str) -> None:
            release(scope, work_id)
            if work_id == pairs[0][0] and not paused.is_set():
                paused.set()
                resume.wait(30)

        results: dict[str, tuple[int, dict[str, Any]]] = {}
        with mock.patch.object(database, "is_retryable", noted), \
                mock.patch.object(playlists, "release_work", holding):
            one = threading.Thread(target=lambda: results.__setitem__("one", self.send(ops[0])))
            one.start()
            self.assertTrue(paused.wait(30))
            two = threading.Thread(target=lambda: results.__setitem__("two", self.send(ops[1])))
            two.start()
            try:
                self.wait_for_lock_waiter()
            finally:
                resume.set()
                one.join(60)
                two.join(60)
        self.assertEqual((results["one"][0], results["two"][0]), (200, 200), results)
        self.assertNotIn("40P01", refusals)

    def test_deleting_an_argument_that_pins_a_moving_version_never_deadlocks(self) -> None:
        from backend.db import database

        source, target = self.work("S"), self.work("T")
        pinned = self.add_manifestation(source)
        argument = argument_commands.create(self.db, self.ctx, name="Pins", kind="argument", sources=[
            {"work_id": source, "manifestation_id": pinned, "pages": ""}])["id"]
        # A tag only the source has: its revision advances after the Versions move.
        tag_commands.tag_work(self.db, self.ctx, source, tag_commands.create(self.db, self.ctx, "Only")["id"])
        op = self.merge_op(source, target)
        refusals: list[str] = []
        retryable = database.is_retryable
        paused, resume = threading.Event(), threading.Event()
        advance_all = merge._advance_all

        def noted(exc: Exception) -> bool:
            refusals.append(str(getattr(exc, "sqlstate", "")))
            return retryable(exc)

        def holding(scope: LibraryScope, scopes: list[tuple[str, str]]) -> None:
            if not paused.is_set():
                paused.set()
                resume.wait(30)
            advance_all(scope, scopes)

        ctx = self.ctx

        def delete() -> None:
            try:
                with self.acting(ctx):
                    argument_commands.delete(self.db, ctx, argument)
                results["delete"] = "deleted"
            except Exception as exc:  # the failure is what the test reports
                results["delete"] = str(getattr(exc, "sqlstate", "")) or type(exc).__name__

        results: dict[str, Any] = {}
        with mock.patch.object(database, "is_retryable", noted), \
                mock.patch.object(merge, "_advance_all", holding):
            merging = threading.Thread(target=lambda: results.__setitem__("merge", self.send(op)))
            merging.start()
            self.assertTrue(paused.wait(30))
            deleting = threading.Thread(target=delete)
            deleting.start()
            try:
                self.wait_for_lock_waiter()
            finally:
                resume.set()
                merging.join(60)
                deleting.join(60)
        self.assertEqual((results["merge"][0], results["delete"]), (200, "deleted"), results)
        self.assertNotIn("40P01", refusals)
        self.assertEqual(self.sql("SELECT 1 FROM prks.argument_sources"), [])

    def test_deleting_another_work_the_same_argument_cites_never_deadlocks(self) -> None:
        from backend.db import database

        source, target, other = self.work("S"), self.work("T"), self.work("Other")
        argument = argument_commands.create(self.db, self.ctx, name="Cites", kind="argument",
                                            sources=self.cited((source, "1"), (other, "2")))["id"]
        # A tag only the source has: its revision advances after the Arguments are held.
        tag_commands.tag_work(self.db, self.ctx, source, tag_commands.create(self.db, self.ctx, "Only")["id"])
        op = self.merge_op(source, target)
        refusals: list[str] = []
        retryable = database.is_retryable
        paused, resume = threading.Event(), threading.Event()
        advance_all = merge._advance_all

        def noted(exc: Exception) -> bool:
            refusals.append(str(getattr(exc, "sqlstate", "")))
            return retryable(exc)

        def holding(scope: LibraryScope, scopes: list[tuple[str, str]]) -> None:
            if not paused.is_set():
                paused.set()
                resume.wait(30)
            advance_all(scope, scopes)

        results: dict[str, Any] = {}

        def send(name: str, data: dict[str, Any]) -> None:
            try:
                results[name] = self.send(data)
            except Exception as exc:  # the failure is what the test reports
                results[name] = (type(exc).__name__, {})

        with mock.patch.object(database, "is_retryable", noted), \
                mock.patch.object(merge, "_advance_all", holding):
            merging = threading.Thread(target=send, args=("merge", op))
            merging.start()
            self.assertTrue(paused.wait(30))
            deleting = threading.Thread(target=send, args=("delete", self.envelope("DELETE_WORK", other, {})))
            deleting.start()
            try:
                self.wait_for_lock_waiter()
            finally:
                resume.set()
                merging.join(60)
                deleting.join(60)
        self.assertEqual((results["merge"][0], results["delete"][0]), (200, 200), results)
        self.assertNotIn("40P01", refusals)
        self.assertEqual([(row["work_id"], row["pages"]) for row in self.rows("argument_sources", "argument_id", argument)],
                         [(target, "1")])

    def test_disjoint_merges_whose_sources_one_argument_cites_never_deadlock(self) -> None:
        from backend.db import database
        from backend.domain.works import lifecycle

        pairs = [(self.work("S1"), self.work("T1")), (self.work("S2"), self.work("T2"))]
        other = self.work("Other")
        argument = argument_commands.create(self.db, self.ctx, name="Cites", kind="argument", sources=self.cited(
            (pairs[0][0], "1"), (other, "2"), (pairs[1][0], "3")))["id"]
        ops = [self.merge_op(source, target) for source, target in pairs]
        refusals: list[str] = []
        retryable = database.is_retryable
        mark_merged = lifecycle.mark_merged
        # Both hold their pair before either writes a citation.
        barrier = threading.Barrier(2)
        first_calls: list[str] = []

        def noted(exc: Exception) -> bool:
            refusals.append(str(getattr(exc, "sqlstate", "")))
            return retryable(exc)

        def together(scope: LibraryScope, source: str, target: str) -> None:
            mark_merged(scope, source, target)
            if source not in first_calls:
                first_calls.append(source)
                barrier.wait(30)

        results: dict[str, Any] = {}

        def send(name: str, data: dict[str, Any]) -> None:
            try:
                results[name] = self.send(data)
            except Exception as exc:  # the failure is what the test reports
                results[name] = (type(exc).__name__, {})

        with mock.patch.object(database, "is_retryable", noted), \
                mock.patch.object(lifecycle, "mark_merged", together):
            threads = [threading.Thread(target=send, args=(name, op)) for name, op in zip(("one", "two"), ops)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(60)
        self.assertNotIn("40P01", refusals)
        codes = sorted((status, body.get("code")) for status, body in results.values())
        self.assertIn(codes, ([(200, "ACKNOWLEDGED"), (200, "ACKNOWLEDGED")],
                              [(200, "ACKNOWLEDGED"), (409, "MERGE_PLAN_CHANGED")]), results)
        merged = {source: target for (source, target), (status, _) in zip(pairs, (results["one"], results["two"]))
                  if status == 200}
        self.assertEqual(self.sql("SELECT order_index, work_id FROM prks.argument_sources WHERE argument_id = %s"
                                  " ORDER BY order_index", (argument,)),
                         [{"order_index": i, "work_id": work_id} for i, work_id in enumerate(
                             (merged.get(pairs[0][0], pairs[0][0]), other, merged.get(pairs[1][0], pairs[1][0])))])

    def test_a_merge_without_two_playlists_locks_no_empty_order_scope(self) -> None:
        playlist = playlist_commands.create(self.db, self.ctx, "Queue")
        unfiled = (self.work("S1"), self.work("T1"))
        one = (self.work("S2"), self.work("T2"))
        playlist_commands.add_item(self.db, self.ctx, playlist, one[0])
        for source, target in (unfiled, one):
            self.merge(source, target)
        self.assertEqual(self.sql("SELECT scope_id FROM prks.entity_revisions WHERE scope_type = %s AND scope_id = ''",
                                  (playlists.ORDER_SCOPE_TYPE,)), [])
        self.assertEqual(self.rows("playlist_items", "work_id", one[1])[0]["playlist_id"], playlist)

    def test_a_tag_added_after_the_preview_needs_a_new_preview_and_then_moves(self) -> None:
        source, target = self.work("S"), self.work("T")
        tag = tag_commands.create(self.db, self.ctx, "Late")["id"]
        token = self.preview(source, target)["plan_token"]
        tag_commands.tag_work(self.db, self.ctx, source, tag)
        with self.assertRaises(merge.MergeRefused) as caught:
            work_commands.merge_works(self.db, self.ctx, source, target, token, {}, test_key("POST /api/works/{work_id}/merge"))
        self.assertEqual(caught.exception.result["code"], "MERGE_PLAN_CHANGED")
        self.merge(source, target)
        self.assertEqual([row["tag_id"] for row in self.rows("work_tags", "work_id", target)], [tag])


class RouteTests(WorkMergeTestCase):
    def route(self, method: str, target: str, body: Any = None) -> tuple[int, Any]:
        return call_route(self.library, method, target, body)

    def test_preview_merge_and_the_old_link(self) -> None:
        source, target = self.work("Source"), self.work("Target")
        status, preview = self.route("POST", f"/api/works/{source}/merge-preview", {"target_work_id": target})
        self.assertEqual(status, 200)
        self.assertEqual((preview["source"]["title"], preview["target"]["title"]), ("Source", "Target"))
        self.assertEqual(self.rows("works", "id", source)[0]["id"], source)
        status, merged = self.route("POST", f"/api/works/{source}/merge", {
            "target_work_id": target, "plan_token": preview["plan_token"], "choices": {}})
        self.assertEqual((status, merged), (200, {"status": "merged", "work_id": source, "target_work_id": target,
                                                  "manifestations_moved": 1}))
        status, detail = self.route("GET", f"/api/works/{source}")
        self.assertEqual((status, detail["id"], detail["merged_from"]), (200, target, source))

    def test_a_close_answers_the_merge_as_the_route_did(self) -> None:
        source, target = self.work("Source"), self.work("Target")
        _status, preview = self.route("POST", f"/api/works/{source}/merge-preview", {"target_work_id": target})
        key = str(uuid.uuid4())
        status, merged = call_route(self.library, "POST", f"/api/works/{source}/merge", {
            "target_work_id": target, "plan_token": preview["plan_token"], "choices": {}}, request_key=key)
        self.assertEqual(status, 200)
        status, closed = self.route("POST", f"/api/request-outcomes/{key}/close")
        self.assertEqual((status, closed["response"]), (200, merged))

    def test_refusals_carry_their_code(self) -> None:
        source, target = self.work("Source"), self.work("Target")
        missing = "W-" + uuid.uuid4().hex.upper()
        for path, body, expected in (
                ("merge-preview", {"target_work_id": source}, (400, "MERGE_SAME_WORK")),
                ("merge-preview", {"target_work_id": missing}, (404, "ENTITY_NOT_FOUND")),
                ("merge-preview", {}, (400, "invalid_request")),
                ("merge-preview", {"target_work_id": "W-\x00"}, (400, "invalid_request")),
                ("merge-preview", {"target_work_id": "Target"}, (400, "invalid_request")),
                ("merge", {"target_work_id": target + "\x00", "plan_token": "0" * 64}, (400, "invalid_request")),
                ("merge", {"target_work_id": target, "plan_token": "0" * 64}, (409, "MERGE_PLAN_CHANGED")),
                ("merge", {"target_work_id": target, "plan_token": "t", "choices": {"x": "y"}},
                 (400, "invalid_request"))):
            with self.subTest(path=path, body=body):
                status, answer = self.route("POST", f"/api/works/{source}/{path}", body)
                self.assertEqual((status, answer["code"]), expected)
                self.assertTrue(answer["error"])
        self.assertEqual(len(self.rows("works", "id", source)), 1)

    def test_a_reader_cannot_preview_or_merge(self) -> None:
        source, target = self.work("Source"), self.work("Target")
        from backend.domain.identity.authorization import AccessRefused

        with self.assertRaises(AccessRefused):
            work_commands.merge_preview(self.db, self.reader_context(), source, target)
        token = self.preview(source, target)["plan_token"]
        before = self.snapshot()
        with self.assertRaises(AccessRefused):
            work_commands.merge_works(self.db, self.reader_context(), source, target, token, {}, test_key("POST /api/works/{work_id}/merge"))
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(len(self.rows("works", "id", source)), 1)
