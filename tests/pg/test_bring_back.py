"""Bring back single entries from a backup (#2257): preview, closure, links, revisions, refusals."""

from __future__ import annotations

import json
import time
from datetime import datetime
from typing import Any
from unittest import mock

from backend.domain.annotations import annotation_commands, marked_text, materialize
from backend.domain.annotations.store import Document
from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command, library_query
from backend.domain.maintenance import bring_back, missing, tables
from backend.domain.maintenance.archive import ArchiveRefused
from backend.domain.maintenance.restore import RestoreFailed
from backend.domain.notes import notes
from backend.domain.organization import folder_commands, playlist_commands, tag_commands
from backend.domain.people import group_commands, person_commands, role_commands, roles
from backend.domain.projects import commands as project_commands
from backend.domain.projects.rules import ProjectError
from backend.domain.research import (
    argument_commands,
    concept_commands,
    note_commands,
    position_commands,
    reindex,
)
from backend.domain.works import work_commands
from backend.storage.objects import StorageKey
from tests import acting_context as facade_context
from tests import works_fixtures
from tests.pg import test_restore_round_trip as round_trip
from tests.pg.test_annotations import HIGHLIGHT
from tests.pg.test_page_labels import pdf
from tests.request_keys import test_key

# Rows a returned entry never carries: the ledger, claims, settings, and entries of other surfaces.
_NOT_CARRIED = {
    "prks.sync_operations", "prks.request_outcomes", "prks.object_cleanup_claims", "prks.library_settings",
    "prks.citation_styles", "prks.player_sites", "prks.player_sites_off", "prks.saved_views", "prks.note_templates", "prks.publishers", "prks.publisher_aliases", "prks.publisher_keys",
    "prks.processing_items", "prks.processing_item_drafts", "prks.processing_item_roles", "prks.processing_item_tags",
    "prks.pin_lists", "prks.entity_revisions", "prks.sync_work_lifecycle", "prks.sync_tag_lifecycle", "prks.person_merges",
}


def _when(value: str) -> int:
    """A revision, or a time in milliseconds."""
    return int(value) if value.isdigit() else int(datetime.fromisoformat(value).timestamp() * 1000)


class BringBackTests(round_trip.EveryTableRoundTripTests):
    # The inherited round trip runs in its own module. A class named in this one would run here too.
    test_every_content_table_and_object_kind_round_trips = None  # type: ignore[assignment]
    test_a_library_restored_after_a_merge_is_the_merged_one = None  # type: ignore[assignment]

    def contents(self, path: str) -> dict[missing.Key, dict[str, Any]]:
        listed = bring_back.contents(self.db, self.ctx, path)["entries"]
        return {(entry["kind"], entry["id"]): entry for entry in listed}

    def bring(self, path: str, *chosen: missing.Key) -> dict[str, int]:
        return dict(bring_back.bring_back(self.db, self.ctx, self.objects, path, chosen,
                                          staging_dir=self.staging_dir).added)

    def refuses(self, reason: str, path: str, *chosen: missing.Key) -> None:
        with self.assertRaises(RestoreFailed) as caught:
            self.bring(path, *chosen)
        self.assertEqual(caught.exception.reason, reason, caught.exception.message)

    def reindexes(self, work_id: str) -> int:
        rows = library_query(self.db, self.ctx, lambda scope: scope.execute(
            "SELECT id FROM prks.jobs WHERE library_id = %(library_id)s AND kind = %(kind)s"
            " AND payload->>'work_id' = %(work)s", {"kind": reindex.KIND, "work": work_id}).fetchall())
        return len(rows)

    def ids(self, kind_table: str) -> list[str]:
        return [row["id"] for row in self.sql(f"SELECT id FROM prks.{kind_table} ORDER BY id")]

    def test_every_deleted_entry_comes_back_with_its_rows_objects_and_links(self) -> None:
        ids = self.populate()
        before = self.snapshot()
        archive = self.backup()
        self.assertEqual({entry["state"] for entry in self.contents(archive.path).values()}, {"same"})
        works, arguments = [ids["first"], ids["second"], ids["recorded"]], self.sql("SELECT id, name FROM prks.arguments")
        project_commands.delete(self.db, self.ctx, ids["project"])
        for work in works:
            work_commands.delete(self.db, self.ctx, work)
        self.edit_command(lambda scope: notes.delete(scope, ids["note"]))
        for name in ("Reply", "Base"):
            argument_commands.delete(self.db, self.ctx, next(row["id"] for row in arguments if row["name"] == name))
        for position in self.ids("positions"):
            position_commands.delete(self.db, self.ctx, position)
        for concept in self.ids("concepts"):
            concept_commands.delete(self.db, self.ctx, concept)
        for playlist in self.ids("playlists"):
            playlist_commands.delete(self.db, self.ctx, playlist)
        for folder in self.ids("folders"):
            if self.sql("SELECT title FROM prks.folders WHERE id = %s", (folder,))[0]["title"] == "Reading":
                folder_commands.delete(self.db, self.ctx, folder)
        for group in self.ids("person_groups"):
            group_commands.delete(self.db, self.ctx, group)
        person_commands.delete_if_unlinked(self.db, self.ctx, ids["ada"])
        tag_commands.delete(self.db, self.ctx, ids["tag"])
        for key in archive.manifest["objects"]:
            namespace, name = key.split("/", 1)
            if namespace != "asset-objects":
                self.objects.delete(StorageKey(namespace, name))
        epoch = self.library_row()["epoch"]

        listed = self.contents(archive.path)
        gone = [key for key, entry in listed.items() if entry["state"] == "missing" and key[0] != "tag"]
        self.assertEqual({kind for kind, _ in gone}, set(missing.KINDS))
        started = int(time.time() * 1000) - 1000
        self.bring(archive.path, *gone)

        after = self.snapshot()
        self.assertEqual(self.sql("SELECT cardinality(links) AS n FROM derived.free_notes"), [{"n": 2}])
        projects = ("prks.research_projects", "prks.research_questions", "prks.research_project_links", "prks.passages",
                    "prks.time_marks", "prks.transcripts", "prks.picture_regions", "prks.picture_texts", "prks.picture_tours")
        advanced = {**dict.fromkeys(projects, ("revision",)), "prks.asset_page_labels": ("revision",),
                    "prks.works": ("files_changed_at",), "prks.picture_pages": ("updated_at",),
                    "prks.recordings": ("changed_at",),
                    "prks.assets": ("canonical_annotation_set_revision", "materialized_pdf_annotation_revision")}
        for table in tables.BACKUP_CONTENT_TABLES:
            if table in _NOT_CARRIED:
                continue
            with self.subTest(table=table):
                if table in advanced:
                    counts = [self.columns(table).index(name) for name in advanced[table]]
                    rows, old = ([tuple(cell for at, cell in enumerate(row) if at not in counts) for row in shot[table]]
                                 for shot in (after, before))
                    self.assertEqual(sorted(rows), sorted(old))
                    self.assertTrue(all(_when(row[counts[0]]) >= started for row in after[table]))
                else:
                    self.assertEqual(after[table], before[table])
        library = self.library_row()
        self.assertEqual((library["maintenance"], library["epoch"]), (None, epoch))
        self.assertEqual([run["state"] for run in self.restore_runs()], ["committed"])
        self.assertEqual(self.staging_schemas(), [])
        self.assertEqual({entry["state"] for entry in self.contents(archive.path).values()}, {"same"})
        self.refuses("library_changed", archive.path, gone[0])

    def test_a_file_brings_what_it_needs_and_keeps_newer_work(self) -> None:
        ids = self.populate()
        archive = self.backup()
        first = ("work", ids["first"])
        work_commands.update_metadata(self.db, self.ctx, ids["second"], {"title": "Newer"})
        project_commands.delete(self.db, self.ctx, ids["project"])
        work_commands.delete(self.db, self.ctx, ids["first"])
        tag_commands.delete(self.db, self.ctx, ids["tag"])
        listed = self.contents(archive.path)
        self.assertEqual(listed[("work", ids["second"])]["state"], "older")
        self.assertEqual(listed[first]["needs"], [{"kind": "tag", "id": ids["tag"]}])
        base = self.sql("SELECT max(revision) AS n FROM prks.entity_revisions WHERE scope_id LIKE %s",
                        (f'["{ids["first"]}","title"]',))[0]["n"]
        self.assertEqual(self.bring(archive.path, first), {"work": 1, "tag": 1})
        detail = work_commands.detail(self.db, self.ctx, ids["first"])
        assert detail is not None
        self.assertEqual([tag["name"] for tag in detail["tags"]], ["Philosophy"])
        self.assertEqual(len(detail["roles"]), 1)
        self.assertEqual(self.sql("SELECT title FROM prks.works WHERE id = %s", (ids["second"],))[0]["title"], "Newer")
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.research_projects")[0]["n"], 0)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.argument_sources WHERE work_id = %s",
                                  (ids["first"],))[0]["n"], 2)
        raised = self.sql("SELECT revision FROM prks.entity_revisions WHERE scope_id = %s",
                          (f'["{ids["first"]}","title"]',))[0]["revision"]
        self.assertGreater(raised, base)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM derived.work_search WHERE work_id = %s",
                                  (ids["first"],))[0]["n"], 1)

    def test_a_map_brings_back_the_entry_that_its_place_links_to(self) -> None:
        ids = self.populate()
        archive = self.backup()
        for work in (ids["recorded"], ids["first"]):
            work_commands.delete(self.db, self.ctx, work)
        chosen = ("work", ids["recorded"])
        self.assertIn({"kind": "work", "id": ids["first"]}, self.contents(archive.path)[chosen]["needs"])
        self.bring(archive.path, chosen)
        self.assertEqual(self.sql("SELECT work_id FROM prks.place_links"), [{"work_id": ids["first"]}])

    def test_a_map_that_stayed_is_newer_when_its_place_leads_to_an_entry_that_came_back(self) -> None:
        ids = self.populate()
        archive = self.backup()
        work_commands.delete(self.db, self.ctx, ids["first"])
        query = ("SELECT r.revision, p.updated_at FROM prks.picture_regions r JOIN prks.picture_pages p ON p.asset_id = r.asset_id"
                 " WHERE r.place_id IS NOT NULL")
        before = self.sql(query)[0]
        self.bring(archive.path, ("work", ids["first"]))
        self.assertEqual(self.sql("SELECT work_id FROM prks.place_links"), [{"work_id": ids["first"]}])
        after = self.sql(query)[0]
        self.assertEqual(after["revision"], before["revision"] + 1)
        self.assertGreater(after["updated_at"], before["updated_at"])

    def test_a_list_of_files_that_comes_back_is_newer_than_what_a_page_still_shows(self) -> None:
        work = self.populate()["first"]
        archive = self.backup()
        query = "UPDATE prks.works SET files_changed_at = clock_timestamp() WHERE id = %s RETURNING files_changed_at"
        shown = self.sql(query, (work,))[0]["files_changed_at"]
        work_commands.delete(self.db, self.ctx, work)
        self.bring(archive.path, ("work", work))
        self.assertGreater(self.sql("SELECT files_changed_at FROM prks.works WHERE id = %s", (work,))[0]["files_changed_at"], shown)

    def test_a_map_that_comes_back_has_the_links_that_its_place_got_meanwhile(self) -> None:
        self.populate()
        place = self.sql("SELECT r.id, r.place_id, r.library_id, a.work_id FROM prks.picture_regions r "
                         "JOIN prks.assets a ON a.id = r.asset_id WHERE r.place_id IS NOT NULL")[0]
        other = self.sql("SELECT id, work_id FROM prks.assets WHERE work_id <> %s ORDER BY id LIMIT 1", (place["work_id"],))[0]
        twin, link = generate("RG"), "INSERT INTO prks.place_links (library_id, id, region_id, {}) VALUES (%s, %s, %s, %s)"
        self.sql("INSERT INTO prks.picture_regions (library_id, id, asset_id, number, shape, points, color, name, place_id, revision) "
                 "SELECT library_id, %s, %s, 99, shape, points, color, name, place_id, 1 FROM prks.picture_regions WHERE id = %s",
                 (twin, other["id"], place["id"]))
        archive = self.backup()
        person = person_commands.create(self.db, self.ctx, {"first_name": "Luka", "last_name": "Horvat"})
        self.sql(link.format("person_id"), (place["library_id"], generate("PK"), twin, person))
        work_commands.delete(self.db, self.ctx, place["work_id"])
        self.bring(archive.path, ("work", place["work_id"]))
        links = [{row["person_id"] or row["work_id"] or row["concept_id"] or row["project_id"] for row in self.sql(
            "SELECT * FROM prks.place_links WHERE region_id = %s", (region,))} for region in (place["id"], twin)]
        self.assertIn(person, links[0])
        self.assertEqual(links[0], links[1])
        # A link that the user took away since the backup stays away.
        self.sql("DELETE FROM prks.place_links WHERE person_id = %s", (person,))
        work_commands.delete(self.db, self.ctx, place["work_id"])
        self.bring(archive.path, ("work", place["work_id"]))
        self.assertEqual(self.sql("SELECT id FROM prks.place_links"), [])

    def test_a_link_goes_to_the_entry_that_holds_the_name_now(self) -> None:
        ids = self.populate()
        archive = self.backup()
        work_commands.delete(self.db, self.ctx, ids["first"])
        tag_commands.delete(self.db, self.ctx, ids["tag"])
        newer = tag_commands.create(self.db, self.ctx, "philosophy")["id"]
        self.assertEqual(self.contents(archive.path)[("tag", ids["tag"])]["state"], "name_taken")
        self.assertEqual(self.bring(archive.path, ("work", ids["first"])), {"work": 1})
        self.assertEqual([row["tag_id"] for row in self.sql("SELECT tag_id FROM prks.work_tags")], [newer])

    def test_a_playlist_gets_its_files_back_but_not_from_another_playlist(self) -> None:
        ids = self.populate()
        playlist = self.ids("playlists")[0]
        playlist_commands.add_item(self.db, self.ctx, playlist, ids["second"])
        archive = self.backup()
        playlist_commands.delete(self.db, self.ctx, playlist)
        other = playlist_commands.create(self.db, self.ctx, "Later")
        playlist_commands.add_item(self.db, self.ctx, other, ids["second"])
        self.assertEqual(self.bring(archive.path, ("playlist", playlist)), {"playlist": 1})
        self.assertEqual({row["work_id"]: row["playlist_id"] for row in self.sql(
            "SELECT work_id, playlist_id FROM prks.playlist_items")}, {ids["first"]: playlist, ids["second"]: other})

    def test_a_returned_person_is_credited_again_on_files_that_stayed(self) -> None:
        ids = self.populate()
        archive = self.backup()
        role_commands.remove(self.db, self.ctx, ids["first"], ids["ada"], "Author")
        for group in self.ids("person_groups"):
            group_commands.remove_member(self.db, self.ctx, group, ids["ada"])
        project_commands.delete(self.db, self.ctx, ids["project"])
        person_commands.delete_if_unlinked(self.db, self.ctx, ids["ada"])
        self.assertEqual(self.bring(archive.path, ("person", ids["ada"])), {"person": 1})
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.roles")[0]["n"], 1)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.person_group_members")[0]["n"], 1)

    def merge(self, source: str, target: str) -> None:
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  test_key("POST /api/works/{work_id}/merge"))

    def test_a_credit_that_moved_to_the_merged_file_refuses_an_older_change(self) -> None:
        ids = self.populate()
        source, target = ids["first"], self.create(self.put(b"%PDF-survivor"))
        archive = self.backup()
        role_commands.remove(self.db, self.ctx, source, ids["ada"], "Author")
        for group in self.ids("person_groups"):
            group_commands.remove_member(self.db, self.ctx, group, ids["ada"])
        project_commands.delete(self.db, self.ctx, ids["project"])
        person_commands.delete_if_unlinked(self.db, self.ctx, ids["ada"])
        self.merge(source, target)
        self.assertEqual(self.bring(archive.path, ("person", ids["ada"])), {"person": 1})
        self.assertEqual([row["work_id"] for row in self.sql("SELECT work_id FROM prks.roles")], [target])
        role = roles.Role(target, ids["ada"], "Author")
        status, result = library_command(self.db, self.ctx, Capability.EDIT_LIBRARY, lambda scope: (
            roles.apply_role_operation(scope, role, "ADD_WORK_PERSON_ROLE", "Another name", 0)))
        self.assertEqual((status, result["code"]), (409, "REVISION_CONFLICT"))

    def test_a_merged_file_stays_retired_after_the_file_it_went_into_is_deleted(self) -> None:
        ids = self.populate()
        source, target = ids["first"], self.create(self.put(b"%PDF-survivor"))
        archive = self.backup()
        project_commands.delete(self.db, self.ctx, ids["project"])
        self.merge(source, target)
        work_commands.delete(self.db, self.ctx, target)
        listed = self.contents(archive.path)
        self.assertEqual([listed[("work", one)]["state"] for one in (source, target)], ["merged", "missing"])
        self.refuses("library_changed", archive.path, ("work", source))
        project = ("project", ids["project"])
        self.assertIn({"kind": "work", "id": target}, listed[project]["needs"])
        self.bring(archive.path, project)
        linked = {row["work_id"] for row in self.sql("SELECT work_id FROM prks.research_project_links")}
        self.assertIn(target, linked)
        self.assertEqual(self.ids("works"), sorted([target, ids["second"], ids["recorded"]]))
        self.assertEqual((work_commands.detail(self.db, self.ctx, source, follow=True) or {}).get("id"), target)

    def test_a_credit_on_a_version_that_is_gone_does_not_come_back(self) -> None:
        ids = self.populate()
        version = "MF-" + "A" * 32
        self.sql("INSERT INTO prks.manifestations (library_id, id, work_id) VALUES (%s, %s, %s)",
                 (self.actor.library_id, version, ids["first"]))
        self.sql("UPDATE prks.roles SET manifestation_id = %s WHERE person_id = %s", (version, ids["ada"]))
        archive = self.backup()
        self.sql("DELETE FROM prks.roles WHERE person_id = %s", (ids["ada"],))
        self.sql("DELETE FROM prks.manifestations WHERE id = %s", (version,))
        for group in self.ids("person_groups"):
            group_commands.remove_member(self.db, self.ctx, group, ids["ada"])
        project_commands.delete(self.db, self.ctx, ids["project"])
        person_commands.delete_if_unlinked(self.db, self.ctx, ids["ada"])
        self.assertEqual(self.bring(archive.path, ("person", ids["ada"])), {"person": 1})
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.roles")[0]["n"], 0)

    def test_a_source_on_a_version_that_is_gone_does_not_come_back(self) -> None:
        ids = self.populate()
        version = "MF-" + "A" * 32
        self.sql("INSERT INTO prks.manifestations (library_id, id, work_id) VALUES (%s, %s, %s)",
                 (self.actor.library_id, version, ids["first"]))
        argument = argument_commands.create(self.db, self.ctx, name="Cites a version", kind="argument")["id"]
        self.sql("INSERT INTO prks.argument_sources (library_id, argument_id, order_index, work_id, manifestation_id, pages)"
                 " VALUES (%s, %s, 0, %s, %s, '12'), (%s, %s, 1, %s, NULL, '3')",
                 (self.actor.library_id, argument, ids["first"], version, self.actor.library_id, argument, ids["second"]))
        archive = self.backup()
        self.sql("DELETE FROM prks.arguments WHERE id = %s", (argument,))
        self.sql("DELETE FROM prks.manifestations WHERE id = %s", (version,))
        self.assertEqual(self.bring(archive.path, ("argument", argument)), {"argument": 1})
        self.assertEqual(self.sql("SELECT work_id, manifestation_id, pages FROM prks.argument_sources WHERE argument_id = %s",
                                  (argument,)),
                         [{"work_id": ids["second"], "manifestation_id": None, "pages": "3"}])

    def test_a_citation_comes_back_without_a_passage_that_is_gone(self) -> None:
        self.populate()
        archive = self.backup()
        base = self.sql("SELECT id FROM prks.arguments WHERE name = 'Base'")[0]["id"]
        self.sql("DELETE FROM prks.argument_target_arguments")
        self.sql("DELETE FROM prks.arguments")
        self.sql("DELETE FROM prks.passages")
        self.bring(archive.path, ("argument", base))
        self.assertEqual(self.sql("SELECT pages, passage_id FROM prks.argument_sources WHERE argument_id = %s"
                                  " ORDER BY order_index", (base,)),
                         [{"pages": "1", "passage_id": None}, {"pages": "iv", "passage_id": None}])

    def test_a_citation_never_takes_the_passage_of_another_library(self) -> None:
        self.populate()
        archive = self.backup()
        base = self.sql("SELECT id FROM prks.arguments WHERE name = 'Base'")[0]["id"]
        [passage] = self.sql("SELECT to_jsonb(p) AS held FROM prks.passages p JOIN prks.argument_sources s"
                             " ON s.passage_id = p.id WHERE s.argument_id = %s", (base,))
        self.sql("DELETE FROM prks.argument_target_arguments")
        self.sql("DELETE FROM prks.arguments")
        self.sql("DELETE FROM prks.passages")

        other = self.other_actor().context
        with facade_context.acting_as(other):
            work = works_fixtures.add_work_with_pdf(
                self.db, other, self.storage, "theirs.pdf", lambda sink: sink.write(pdf(7)), title="Theirs")
        [asset] = self.sql("SELECT id FROM prks.assets WHERE library_id = %s AND kind = 'managed_file'", (other.library_id,))
        self.sql("INSERT INTO prks.passages SELECT * FROM jsonb_populate_record(NULL::prks.passages, %s::jsonb)",
                 (json.dumps({**passage["held"], "library_id": other.library_id, "work_id": work,
                              "asset_id": asset["id"], "annotation_id": None, "corrects_passage_id": None}),))
        theirs = argument_commands.create(self.db, other, name="Theirs", kind="argument", sources=[
            {"work_id": work, "pages": "3", "passage_id": passage["held"]["id"]}])

        self.refuses("ids_in_other_library", archive.path, ("argument", base))
        self.assertEqual(self.sql("SELECT argument_id FROM prks.argument_sources"), [{"argument_id": theirs["id"]}])
        self.assertEqual(argument_commands.detail(self.db, other, theirs["id"]), theirs)

    def test_an_edit_from_before_the_deletion_does_not_change_the_returned_project(self) -> None:
        ids = self.populate()
        project = ids["project"]
        archive = self.backup()
        read = self.sql("SELECT revision FROM prks.research_projects WHERE id = %s", (project,))[0]["revision"]
        for title in ("Second", "Third"):
            read = project_commands.update(self.db, self.ctx, project, read, {"title": title})["revision"]
        project_commands.delete(self.db, self.ctx, project)
        self.bring(archive.path, ("project", project))
        with self.assertRaises(ProjectError):
            project_commands.update(self.db, self.ctx, project, read, {"title": "Old edit"})

    def test_a_drawing_from_before_the_deletion_is_not_taken_as_the_returned_pdf(self) -> None:
        ids = self.populate()
        work = ids["first"]

        def edit(comment: str) -> dict[str, Any]:
            now = annotation_commands.materialization(self.db, self.ctx, work)
            assert now is not None
            annotation_commands.save(self.db, self.ctx, work, json.dumps([{**HIGHLIGHT, "comment": comment}]),
                                     base_set_revision=now["canonical_annotation_set_revision"])
            return self.sql("SELECT id, canonical_annotation_set_revision AS revision, content_sha256 AS sha256 "
                            "FROM prks.assets WHERE work_id = %s", (work,))[0]

        def claim(drawn: dict[str, Any]) -> Any:
            return library_command(self.db, self.ctx, Capability.EDIT_LIBRARY, lambda scope: materialize.check_claim(
                scope, work, drawn["revision"], Document(drawn["id"], drawn["sha256"])))

        archive = self.backup()
        drawn = edit("Before the deletion")
        self.assertEqual(claim(drawn), drawn["revision"])
        work_commands.delete(self.db, self.ctx, work)
        self.bring(archive.path, ("work", work))
        now = edit("After the return")
        self.assertIsInstance(claim(drawn), str)
        self.assertEqual(claim(now), now["revision"])

    def test_a_pdf_that_held_its_annotations_and_labels_still_does(self) -> None:
        work = self.populate()["first"]
        self.sql("UPDATE prks.assets SET materialized_pdf_annotation_revision = canonical_annotation_set_revision")
        self.sql("UPDATE prks.asset_page_labels SET materialized_revision = revision")
        archive = self.backup()
        work_commands.delete(self.db, self.ctx, work)
        self.bring(archive.path, ("work", work))
        self.assertEqual(self.sql("SELECT materialized_pdf_annotation_revision = canonical_annotation_set_revision AS same "
                                  "FROM prks.assets WHERE work_id = %s", (work,)), [{"same": True}])
        self.assertEqual(self.sql("SELECT DISTINCT materialized_revision = revision AS same FROM prks.asset_page_labels"),
                         [{"same": True}])

    def test_a_highlight_whose_text_was_not_read_before_the_backup_is_read(self) -> None:
        work = self.populate()["first"]
        asset = self.sql("SELECT id FROM prks.assets WHERE work_id = %s AND kind = 'managed_file'", (work,))[0]["id"]
        self.sql("UPDATE prks.annotations SET marked_text = '', marked_sha256 = NULL, marked_failed = false WHERE asset_id = %s", (asset,))
        archive = self.backup()
        work_commands.delete(self.db, self.ctx, work)
        self.sql("DELETE FROM prks.jobs WHERE kind = %s", (marked_text.KIND,))
        self.bring(archive.path, ("work", work))
        self.assertEqual(self.sql("SELECT payload FROM prks.jobs WHERE kind = %s", (marked_text.KIND,)),
                         [{"payload": {"asset_id": asset}}])

    def test_free_space_is_needed_for_the_chosen_objects_only(self) -> None:
        ids = self.populate()
        folder = folder_commands.create(self.db, self.ctx, "Empty", "", None)
        archive = self.backup()
        folder_commands.delete(self.db, self.ctx, folder)
        work_commands.delete(self.db, self.ctx, ids["first"])
        with mock.patch("backend.domain.maintenance.archive.os.statvfs", return_value=mock.Mock(f_bavail=0, f_frsize=1)):
            self.assertEqual(self.bring(archive.path, ("folder", folder)), {"folder": 1})
            self.refuses("disk_space", archive.path, ("work", ids["first"]))

    def test_a_note_brings_the_concepts_and_arguments_it_links_to(self) -> None:
        ids = self.populate()
        argument = argument_commands.create(self.db, self.ctx, name="Cited", kind="argument")["id"]
        concept = concept_commands.create(self.db, self.ctx, "Embodied  Mind")["id"]
        note_commands.save(self.db, self.ctx, ids["second"],
                           f"See [[concept:embodied mind]] and [[argument:{argument}|Cited]]")
        archive = self.backup()
        work_commands.delete(self.db, self.ctx, ids["second"])
        argument_commands.delete(self.db, self.ctx, argument)
        concept_commands.delete(self.db, self.ctx, concept)
        second = ("work", ids["second"])
        self.assertEqual(self.contents(archive.path)[second]["needs"],
                         [{"kind": "argument", "id": argument}, {"kind": "concept", "id": concept}])
        self.assertEqual(self.bring(archive.path, second), {"work": 1, "argument": 1, "concept": 1})

    def test_a_note_that_stayed_finds_a_returned_concept_again(self) -> None:
        ids = self.populate()
        concept = concept_commands.create(self.db, self.ctx, "Embodied  Mind")["id"]
        concept_commands.replace_aliases(self.db, self.ctx, concept, ["Felt sense"])
        note_commands.save(self.db, self.ctx, ids["second"], "See [[concept:felt sense]]")
        archive = self.backup()
        concept_commands.replace_aliases(self.db, self.ctx, concept, [])
        concept_commands.delete(self.db, self.ctx, concept)
        waiting = self.reindexes(ids["second"])
        self.bring(archive.path, ("concept", concept))
        self.assertEqual(self.reindexes(ids["second"]), waiting + 1)

    def test_only_the_objects_of_the_chosen_entries_are_staged(self) -> None:
        ids = self.populate()
        folder = folder_commands.create(self.db, self.ctx, "Empty", "", None)
        archive = self.backup()
        folder_commands.delete(self.db, self.ctx, folder)
        work_commands.delete(self.db, self.ctx, ids["first"])
        for chosen, namespaces in ((("folder", folder), set()),
                                   (("work", ids["first"]), {"asset-objects", "remote-images"})):
            with self.subTest(chosen=chosen[0]), \
                    mock.patch.object(bring_back, "stage_objects", wraps=bring_back.stage_objects) as staged:
                self.bring(archive.path, chosen)
                self.assertEqual({key.namespace for key in staged.call_args.args[-1]}, namespaces)

    def test_a_failure_adds_nothing_and_ends_the_run(self) -> None:
        ids = self.populate()
        archive = self.backup()
        work_commands.delete(self.db, self.ctx, ids["first"])
        before = self.snapshot()
        with mock.patch.object(bring_back._Rows, "derive", side_effect=RuntimeError):
            self.refuses("internal", archive.path, ("work", ids["first"]))
        self.assertEqual(self.snapshot(), before)
        self.assertEqual([run["state"] for run in self.restore_runs()], ["failed"])
        self.assertEqual(self.staging_schemas(), [])
        self.refuses("library_changed", archive.path, ("work", ids["second"]))

    def test_a_backup_of_another_library_is_refused(self) -> None:
        self.populate()
        archive = self.backup()
        with mock.patch("backend.domain.maintenance.archive.Archive.library_id",
                        new_callable=mock.PropertyMock, return_value="LIB-" + "0" * 32):
            with self.assertRaises(ArchiveRefused) as caught:
                self.contents(archive.path)
            self.assertEqual(caught.exception.reason, "other_library")
            self.refuses("other_library", archive.path, ("work", "W-" + "0" * 32))

    def test_the_member_of_another_library_brings_nothing_back_here(self) -> None:
        ids = self.populate()
        archive = self.backup()
        tables = ("time_marks", "picture_regions", "picture_texts")
        before = {table: self.sql(f"SELECT * FROM prks.{table}") for table in tables}
        self.assertTrue(all(before.values()))
        other = self.other_actor().context
        with self.assertRaises(RestoreFailed) as caught:
            bring_back.bring_back(self.db, other, self.objects, archive.path, [("work", ids["recorded"])],
                                  staging_dir=self.staging_dir)
        self.assertEqual(caught.exception.reason, "other_library")
        self.assertEqual({table: self.sql(f"SELECT * FROM prks.{table}") for table in tables}, before)
