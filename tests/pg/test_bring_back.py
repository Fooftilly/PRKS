"""Bring back single entries from a backup (#2257): preview, closure, links, revisions, refusals."""

from __future__ import annotations

from typing import Any
from unittest import mock

from backend.domain.maintenance import bring_back, missing, tables
from backend.domain.maintenance.archive import ArchiveRefused
from backend.domain.maintenance.restore import RestoreFailed
from backend.domain.organization import folder_commands, playlist_commands, tag_commands
from backend.domain.people import group_commands, person_commands, role_commands
from backend.domain.projects import commands as project_commands
from backend.domain.research import argument_commands, concept_commands, position_commands
from backend.domain.works import work_commands
from backend.storage.objects import StorageKey
from tests.pg.test_restore_round_trip import EveryTableRoundTripTests

# Rows a returned entry never carries: the ledger, claims, settings, and entries of other surfaces.
_NOT_CARRIED = {
    "prks.sync_operations", "prks.request_outcomes", "prks.object_cleanup_claims", "prks.library_settings",
    "prks.citation_styles", "prks.saved_views", "prks.publishers", "prks.publisher_aliases", "prks.publisher_keys",
    "prks.processing_items", "prks.processing_item_drafts", "prks.processing_item_roles", "prks.processing_item_tags",
    "prks.entity_revisions", "prks.sync_work_lifecycle", "prks.sync_tag_lifecycle", "prks.person_merges",
}


class BringBackTests(EveryTableRoundTripTests):
    # The inherited round trip runs in its own module.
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

    def ids(self, kind_table: str) -> list[str]:
        return [row["id"] for row in self.sql(f"SELECT id FROM prks.{kind_table} ORDER BY id")]

    def test_every_deleted_entry_comes_back_with_its_rows_objects_and_links(self) -> None:
        ids = self.populate()
        before = self.snapshot()
        archive = self.backup()
        self.assertEqual({entry["state"] for entry in self.contents(archive.path).values()}, {"same"})
        works, arguments = [ids["first"], ids["second"]], self.sql("SELECT id, name FROM prks.arguments")
        project_commands.delete(self.db, self.ctx, ids["project"])
        for work in works:
            work_commands.delete(self.db, self.ctx, work)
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
        self.bring(archive.path, *gone)

        after = self.snapshot()
        advanced = {"prks.research_projects", "prks.research_questions", "prks.research_project_links", "prks.passages"}
        for table in tables.BACKUP_CONTENT_TABLES:
            if table in _NOT_CARRIED:
                continue
            with self.subTest(table=table):
                if table in advanced:
                    at = self.columns(table).index("revision")
                    expected = sorted((*row[:at], str(int(row[at]) + 1), *row[at + 1:]) for row in before[table])
                    self.assertEqual(sorted(after[table]), expected)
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
                                  (ids["first"],))[0]["n"], 1)
        raised = self.sql("SELECT revision FROM prks.entity_revisions WHERE scope_id = %s",
                          (f'["{ids["first"]}","title"]',))[0]["revision"]
        self.assertGreater(raised, base)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM derived.work_search WHERE work_id = %s",
                                  (ids["first"],))[0]["n"], 1)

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
