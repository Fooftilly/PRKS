"""A round trip over every content table and object kind (L-B-1 #639; §11.4).

The fixture writes at least one row of every table on
``tables.BACKUP_CONTENT_TABLES`` (the test fails when a new content table has
none) and stores an object of every namespace: Work PDFs, a Processing upload,
a Person portrait and a saved note figure. After a backup, the Library is changed in every family;
the restore must bring back each table exactly, generated columns included,
and every archived object must be stored with its bytes.
"""

from __future__ import annotations

import io
import json
import uuid
from typing import Any

from psycopg import sql

from backend.domain.identity.library_scope import Capability, Isolation, library_command
from backend.domain.maintenance import tables
from backend.domain.objects import portraits, remote_images
from backend.domain.processing import commands as processing
from backend.domain.projects import commands as project_commands
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, NAMESPACE_PORTRAITS, NAMESPACES, StorageKey
from tests.pg.test_annotations import HIGHLIGHT
from tests.pg.test_objects_portraits import image
from tests.pg.test_restore_commit import RestoreTestCase
from backend.domain.organization import folder_commands
from backend.domain.organization import playlist_commands
from backend.domain.organization import tag_commands
from backend.domain.notes import templates as note_templates
from backend.domain.saved_views import commands as saved_view_commands
from backend.domain.settings import commands as settings_commands
from tests.acting_context import current_context
from backend.domain.people import group_commands
from backend.domain.people import publisher_commands
from backend.domain.people import role_commands
from tests.request_keys import test_key
from tests import notes_fixtures, people_fixtures
from backend.domain.research import argument_commands
from backend.domain.research import concept_commands
from backend.domain.research import note_commands
from backend.domain.research import position_commands
from backend.domain.annotations import annotation_commands
from backend.domain.works import player_sites, work_commands

# Identity columns the restore renumbers from the live sequence (see the staging tests).
_RENUMBERED = {"seq"}


def _hex_id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex.upper()}"


class EveryTableRoundTripTests(RestoreTestCase):
    def edit_command(self, fn: Any) -> Any:
        return library_command(self.db, self.actor.context, Capability.EDIT_LIBRARY, fn,
                               isolation=Isolation.READ_COMMITTED)

    def primary(self, work_id: str) -> str:
        return self.sql("SELECT primary_manifestation_id AS id FROM prks.works WHERE id = %s",
                        (work_id,))[0]["id"]

    def populate(self) -> dict[str, str]:
        lib = self.library
        first = self.create(self.put(b"%PDF-first"))
        second = self.create(self.put(b"%PDF-second"))
        # Works family: a second Manifestation with a relation, an identifier, a decision, a note.
        revision = _hex_id("MF")
        self.sql("INSERT INTO prks.manifestations (library_id, id, work_id) VALUES (%s, %s, %s)",
                 (self.actor.library_id, revision, first))
        self.sql("INSERT INTO prks.manifestation_relations (library_id, work_id, from_id, to_id, relation) "
                 "VALUES (%s, %s, %s, %s, 'revision_of')", (self.actor.library_id, first, revision,
                                                             self.primary(first)))
        self.sql("INSERT INTO prks.manifestation_identifiers (library_id, manifestation_id, scheme, value, "
                 "normalized) VALUES (%s, %s, 'doi', '10.1000/X', '10.1000/x')",
                 (self.actor.library_id, self.primary(first)))
        low, high = sorted((first, second))
        self.sql("INSERT INTO prks.duplicate_decisions (library_id, entity_type, low_id, high_id, decision) "
                 "VALUES (%s, 'work', %s, %s, 'not_duplicate')", (self.actor.library_id, low, high))
        self.sql("INSERT INTO prks.request_outcomes (library_id, request_key, user_id, outcome, route, "
                 "request_sha256, response) VALUES (%s, %s, %s, 'committed', 'POST /api/works/import', %s, %s)",
                 (self.actor.library_id, str(uuid.uuid4()), self.actor.user_id, "0" * 64,
                  f'{{"created": [{{"number": 1, "work_id": "{second}"}}]}}'))
        gone = self.create(self.put(b"%PDF-deleted"))
        work_commands.delete(lib.database, current_context(), gone)  # its object is claimed for cleanup
        self.sql("INSERT INTO prks.sync_work_lifecycle (library_id, work_id, state) VALUES (%s, %s, 'deleted')",
                 (self.actor.library_id, gone))
        # People.
        ada = people_fixtures.add_person(lib.database, current_context(), "Ada", "Lovelace", image_url="https://example.org/ada.png")
        self.sql("INSERT INTO prks.person_aliases (library_id, person_id, position, alias) "
                 "VALUES (%s, %s, 0, 'A. Lovelace')", (self.actor.library_id, ada))
        role_commands.add(lib.database, current_context(), ada, first, "Author")
        self.sql("INSERT INTO prks.person_merges (library_id, person_id, target_person_id) VALUES (%s, %s, %s)",
                 (self.actor.library_id, "P-" + uuid.uuid4().hex.upper(), ada))
        self.sql("INSERT INTO prks.request_outcomes (library_id, request_key, user_id, outcome) "
                 "VALUES (%s, %s, %s, 'closed')", (self.actor.library_id, str(uuid.uuid4()), self.actor.user_id))
        group = group_commands.create(lib.database, current_context(), "Analysts")
        group_commands.add_member(lib.database, current_context(), group, ada)
        publisher = publisher_commands.create(lib.database, current_context(), "Penguin")["id"]
        publisher_commands.add_alias(lib.database, current_context(), publisher, "Penguin Books")
        portrait = portraits.store(self.objects, image())
        self.edit_command(lambda scope: portraits.commit(scope, self.objects, ada, "https://example.org/ada.png",
                                                    portrait))
        # Organization.
        tag = tag_commands.create(lib.database, current_context(), "Philosophy")["id"]
        tag_commands.add_alias(lib.database, current_context(), tag, "Phil")
        tag_commands.tag_work(lib.database, current_context(), first, tag)
        tag_commands.delete(lib.database, current_context(), tag_commands.create(lib.database, current_context(), "Retired")["id"])
        folder = folder_commands.create(lib.database, current_context(), "Reading")
        folder_commands.file_work(lib.database, current_context(), folder, first)
        tag_commands.tag_folder(lib.database, current_context(), folder, tag)
        playlist = playlist_commands.create(lib.database, current_context(), "Queue")
        playlist_commands.add_item(lib.database, current_context(), playlist, first)
        saved_view_commands.create(lib.database, current_context(), "Culture", {"mode": "all", "q": "culture", "tag": "", "author": "",
                                          "publisher": "", "copy_kind": "", "copy_place": ""}, test_key("POST /api/saved-views"))
        work_commands.update_metadata(lib.database, current_context(), first,
                                      {"copy_kind": "paper", "copy_place": "Home, shelf 3", "borrowed_until": "2027-01-20",
                                       "quote_permission": "Only without the name", "archive_name": "State Archive",
                                       "archive_collection": "Harbour Office", "archive_box": "4", "archive_folder": "12"})
        settings_commands.patch(lib.database, current_context(), {"annotation_author": "Ada"})
        self.sql("INSERT INTO prks.citation_styles (library_id, id, title, csl) VALUES (%s, %s, 'House', '<style/>')",
                 (self.actor.library_id, "custom-" + "a" * 32))
        player_sites.added(lib.database, current_context(), player_sites.Learned(
            "tube.example.org", "/w/{id}", "https://tube.example.org/videos/embed/{id}", "https://tube.example.org/videos/embed/1"))
        player_sites.switched(lib.database, current_context(), "ted", False)
        # Research.
        engines = concept_commands.create(lib.database, current_context(), "Engines")["id"]
        note_commands.save(lib.database, current_context(), first, "On [[concept:Engines]] ![figure](https://example.org/figure.png)")
        figure = remote_images.store(self.objects, image())
        self.edit_command(lambda scope: remote_images.commit(scope, self.objects, "https://example.org/figure.png",
                                                             figure))
        concept_commands.replace_aliases(lib.database, current_context(), engines, ["Machines"])
        concept_commands.replace_parents(lib.database, current_context(), engines, [concept_commands.create(lib.database, current_context(), "Mechanism")["id"]])
        claim = position_commands.create(lib.database, current_context(), "Engines compute")["id"]
        base = argument_commands.create(lib.database, current_context(), name="Base", kind="argument", sources=[{"work_id": first, "manifestation_id": revision, "pages": "1"}], targets=[{"type": "position", "id": claim, "verdict_id": "supports"}])["id"]
        argument_commands.create(lib.database, current_context(), name="Reply", kind="argument", targets=[{"type": "argument", "id": base, "verdict_id": "opposes"}])
        annotation_commands.save(lib.database, current_context(), first, json.dumps([HIGHLIGHT]), base_set_revision=0)
        self.sql("UPDATE prks.assets SET pdf_missing_annotation_ids = %s::jsonb WHERE work_id = %s",
                 (json.dumps([HIGHLIGHT["id"]]), first))
        # Research Projects: a question under a question, and a link to a Work.
        project = project_commands.create(lib.database, current_context(), {"title": "Inquiry"},
                                          test_key("POST /api/projects"))["id"]
        question = project_commands.create_question(lib.database, current_context(), project, {"statement": "Why?"},
                                                    test_key("POST /api/projects/{project_id}/questions"))
        parent_id = question["id"]
        project_commands.create_question(lib.database, current_context(), project,
                                         {"statement": "How?", "parent_question_id": parent_id},
                                         test_key("POST /api/projects/{project_id}/questions"))
        project_commands.add_link(lib.database, current_context(), project,
                                  {"target": {"type": "work", "id": first}, "question_id": parent_id,
                                   "role": "answer", "locator": "p. 2"})
        # Notes: one that names a Concept and an Argument, in the Project.
        note = notes_fixtures.add_note(self.db, self.ctx, "Compare", f"[[concept:Engines]] [[argument:{base}]]")
        project_commands.add_link(lib.database, current_context(), project, {"target": {"type": "note", "id": note}})
        note_templates.create(self.db, self.ctx, "Reading", "## Claim", test_key("POST /api/note-templates"))
        self.sql("INSERT INTO prks.asset_page_labels (library_id, asset_id, native_sha256, page_count, "
                 "native_ranges, custom_ranges, revision) "
                 "SELECT library_id, id, ingest_sha256, 12, %s::jsonb, %s::jsonb, 3 FROM prks.assets "
                 "WHERE work_id = %s",
                 ('[{"page_index":0,"style":"roman_lower","prefix":"","first_number":1}]',
                  '[{"page_index":4,"style":"decimal","prefix":"A-","first_number":7}]', first))
        self.sql("INSERT INTO prks.reading_places (library_id, asset_id, user_id, page, read_at) "
                 "SELECT library_id, id, %s, 12, '2026-05-01 10:00:00.123456+00' FROM prks.assets WHERE work_id = %s",
                 (self.actor.user_id, first))
        self.sql("INSERT INTO prks.pin_lists (library_id, user_id, pins, changed_at) "
                 "VALUES (%s, %s, jsonb_build_array(jsonb_build_object('type', 'work', 'id', %s::text)), "
                 "'2026-05-01 10:00:00.123456+00')", (self.actor.library_id, self.actor.user_id, first))
        # Passages: one made from the annotation, and its correction.
        for passage_id, corrects, annotation in (("PS-" + "1" * 32, None, HIGHLIGHT["id"]),
                                                 ("PS-" + "2" * 32, "PS-" + "1" * 32, None)):
            self.sql("INSERT INTO prks.passages (library_id, id, asset_id, work_id, source_sha256, page_index_start,"
                     " page_index_end, page_label_start, page_label_end, quote, prefix, geometry, capture_method,"
                     " annotation_id, corrects_passage_id, title, revision) "
                     "SELECT library_id, %s, id, work_id, ingest_sha256, 3, 4, 'iv', 'A-7', %s, 'before ',"
                     " %s::jsonb, 'pdf_text', %s, %s, 'Kept', 2 FROM prks.assets WHERE work_id = %s",
                     (passage_id, "Quoted\ntext", '[{"page_index":3,"rects":[[1,2,3,4]]},'
                      '{"page_index":4,"rects":[[1,2,3,4]]}]', annotation, corrects, first))
        # A recording, measured, with a mark and a transcript.
        sound = b"ID3\x04" + b"\0" * 60
        talk = processing.upload(self.db, self.actor.context, self.objects, upload_key=uuid.uuid4().hex,
                                 filename="talk.mp3", body=io.BytesIO(sound), content_length=len(sound),
                                 max_bytes=1024, media_format="mp3").item
        recorded = processing.import_one(self.db, self.actor.context, self.objects, talk["id"]).work_id
        self.sql("INSERT INTO prks.recordings (library_id, asset_id, duration_ms, bars) "
                 "SELECT library_id, id, 3012000, '\\x000cff' FROM prks.assets WHERE work_id = %s", (recorded,))
        self.sql("INSERT INTO prks.time_marks (library_id, id, asset_id, at_ms, name, revision) "
                 "SELECT library_id, %s, id, 754000, 'The question', 2 FROM prks.assets WHERE work_id = %s",
                 ("MK-" + "1" * 32, recorded))
        self.sql("INSERT INTO prks.transcripts (library_id, id, asset_id, name, cues, revision) "
                 "SELECT library_id, %s, id, 'talk.sr.vtt', '[{\"at_ms\": 5, \"end_ms\": null, \"text\": \"Đorđe\"}]', 3 "
                 "FROM prks.assets WHERE work_id = %s", ("TR-" + "1" * 32, recorded))
        # The name of a further file. Only its row matters here.
        self.sql("INSERT INTO prks.more_files (library_id, asset_id, name) SELECT library_id, id, 'Đorđe.csv' FROM prks.assets"
                 " WHERE work_id = %s", (recorded,))
        # A page of a source of pictures. Only its row matters here.
        self.sql("INSERT INTO prks.picture_pages (library_id, asset_id, position, turn, name) "
                 "SELECT library_id, id, 0, 90, 'Đorđe 1.jpg' FROM prks.assets WHERE work_id = %s", (recorded,))
        # Where that page came from, as a library names it.
        self.sql("INSERT INTO prks.iiif_sources (library_id, manifestation_id, manifest_url, holder, rights_url, search_url, search_version) "
                 "SELECT library_id, manifestation_id, 'https://library.example/m', 'Đorđe', 'http://library.example/r', "
                 "'https://library.example/s', 2 FROM prks.assets WHERE work_id = %s", (recorded,))
        self.sql("INSERT INTO prks.iiif_pages (library_id, asset_id, version, width, height, small_url, canvas, canvas_width, canvas_height) "
                 "SELECT library_id, id, 3, 5, 6, 'https://library.example/1.jpg', 'https://library.example/c', 7, 8 "
                 "FROM prks.assets WHERE work_id = %s", (recorded,))
        self.sql("INSERT INTO prks.picture_tours (library_id, id, manifestation_id, title, steps, revision) "
                 "SELECT library_id, %s, manifestation_id, 'Đorđe', jsonb_build_array(jsonb_build_object('asset_id', id, "
                 "'box', '[0, 0, 0.5, 1]'::jsonb, 'title', 'Two lists', 'note', '')), 3 FROM prks.assets WHERE work_id = %s",
                 ("PT-" + "1" * 32, recorded))
        self.sql("INSERT INTO prks.picture_regions (library_id, id, asset_id, number, shape, points, color, comment, revision) "
                 "SELECT library_id, %s, id, 2, 'rect', '[0.1, 0.2, 0.5, 0.4]', '#ffcd45', 'Đorđe', 4 FROM prks.assets WHERE work_id = %s",
                 ("RG-" + "1" * 32, recorded))
        self.sql("INSERT INTO prks.picture_regions (library_id, id, asset_id, number, shape, points, color, name, place_id, revision) "
                 "SELECT library_id, %s, id, 3, 'point', '[0.1, 0.2]', '#ffcd45', 'Luka', %s, 2 FROM prks.assets WHERE work_id = %s",
                 ("RG-" + "2" * 32, "PL-" + "2" * 32, recorded))
        self.sql("INSERT INTO prks.place_links (library_id, id, region_id, work_id) "
                 "SELECT library_id, %s, %s, id FROM prks.works WHERE id = %s", ("PK-" + "1" * 32, "RG-" + "2" * 32, first))
        self.sql("INSERT INTO prks.picture_texts (library_id, asset_id, text, revision) "
                 "SELECT library_id, id, 'Dear Đorđe', 5 FROM prks.assets WHERE work_id = %s", (recorded,))
        # A citation that quotes a Passage.
        self.sql("INSERT INTO prks.argument_sources (library_id, argument_id, order_index, work_id, pages, passage_id)"
                 " VALUES (%s, %s, 1, %s, 'iv', %s)", (self.actor.library_id, base, first, "PS-" + "1" * 32))
        # Processing: a ready item whose draft has roles and tags.
        data = b"%PDF-1.4\n% queued\n%%EOF\n"
        item = processing.upload(self.db, self.actor.context, self.objects, upload_key=uuid.uuid4().hex,
                                 filename="queued.pdf", body=io.BytesIO(data), content_length=len(data),
                                 max_bytes=1024 * 1024).item
        processing.edit(self.db, self.actor.context, item["id"], 0, {
            "title": "Queued", "roles": [{"person_id": ada, "role_type": "Author"}], "tags": [{"id": tag}]})
        self.ledger_row(self.actor, first)
        return {"first": first, "second": second, "tag": tag, "ada": ada, "project": project, "note": note,
                "recorded": recorded}

    def columns(self, table: str) -> list[str]:
        schema, name = table.split(".")
        rows = self.sql("SELECT column_name FROM information_schema.columns WHERE table_schema = %s "
                        "AND table_name = %s ORDER BY ordinal_position", (schema, name))
        return [row["column_name"] for row in rows if row["column_name"] not in _RENUMBERED]

    def table_rows(self, table: str) -> list[tuple[Any, ...]]:
        columns = self.columns(table)
        schema, name = table.split(".")
        query = sql.SQL("SELECT {cols} FROM {table} WHERE library_id = %s ORDER BY {cols}").format(
            cols=sql.SQL(", ").join(sql.SQL("{}::text").format(sql.Identifier(c)) for c in columns),
            table=sql.Identifier(schema, name))
        return [tuple(row.values()) for row in self.sql(query, (self.actor.library_id,))]

    def snapshot(self) -> dict[str, list[tuple[Any, ...]]]:
        return {table: self.table_rows(table) for table in tables.BACKUP_CONTENT_TABLES}

    def test_every_content_table_and_object_kind_round_trips(self) -> None:
        ids = self.populate()
        before = self.snapshot()
        empty = sorted(table for table, rows in before.items() if not rows)
        self.assertEqual(empty, [], "every content table needs a fixture row")
        result = self.backup()
        namespaces = {key.split("/", 1)[0] for key in result.manifest["objects"]}
        self.assertEqual(namespaces, set(NAMESPACES))

        # Change every family after the backup.
        work_commands.delete(self.db, self.ctx, ids["second"])
        work_commands.update_metadata(self.db, self.ctx, ids["first"], {"title": "Changed"})
        tag_commands.delete(self.db, self.ctx, ids["tag"])
        people_fixtures.add_person(self.db, self.ctx, "Later", "Person")
        self.sql("DELETE FROM prks.library_settings")
        self.sql("DELETE FROM prks.citation_styles")
        self.sql("DELETE FROM prks.player_sites")
        self.sql("DELETE FROM prks.player_sites_off")
        self.sql("DELETE FROM prks.note_templates")
        self.sql("DELETE FROM prks.sync_operations")
        project_commands.delete(self.db, self.ctx, ids["project"])
        self.sql("DELETE FROM prks.argument_sources")
        self.sql("DELETE FROM prks.passages")
        for table in ("research_projects", "research_questions", "research_project_links", "passages"):
            self.assertEqual(self.snapshot()[f"prks.{table}"], [], table)
        self.assertNotEqual(self.snapshot(), before)
        # Lose every archived object, so the restore must write each one back from the archive.
        for key in result.manifest["objects"]:
            namespace, name = key.split("/", 1)
            self.objects.delete(StorageKey(namespace, name))
            self.assertIsNone(self.objects.stat(StorageKey(namespace, name)))

        restored = self.restore(result.path)
        self.assertEqual((restored.objects_written, restored.objects_reused), (len(result.manifest["objects"]), 0))
        after = self.snapshot()
        for table in tables.BACKUP_CONTENT_TABLES:
            with self.subTest(table=table):
                self.assertEqual(after[table], before[table])
        for key, entry in result.manifest["objects"].items():
            namespace, name = key.split("/", 1)
            with self.subTest(object=key):
                self.assertTrue(self.objects.verify(StorageKey(namespace, name), entry["sha256"]))
        self.assertIn(NAMESPACE_ASSET_OBJECTS, namespaces)
        self.assertIn(NAMESPACE_PORTRAITS, namespaces)

    def test_a_library_restored_after_a_merge_is_the_merged_one(self) -> None:
        source = self.create(self.put(b"%PDF-merged away"))
        target = self.create(self.put(b"%PDF-survivor"))
        tag = tag_commands.create(self.db, self.ctx, "Moved")["id"]
        tag_commands.tag_work(self.db, self.ctx, source, tag)
        annotation_commands.save(self.db, self.ctx, source, json.dumps([HIGHLIGHT]), base_set_revision=0)
        preview = work_commands.merge_preview(self.db, self.ctx, source, target)
        work_commands.merge_works(self.db, self.ctx, source, target, preview["plan_token"],
                                  {name: "target" for name in preview["choices"]},
                                  test_key("POST /api/works/{work_id}/merge"))
        before = self.snapshot()
        result = self.backup()
        work_commands.delete(self.db, self.ctx, target)
        self.assertNotEqual(self.snapshot(), before)
        self.restore(result.path)
        after = self.snapshot()
        for table in tables.BACKUP_CONTENT_TABLES:
            with self.subTest(table=table):
                self.assertEqual(after[table], before[table])
        followed = work_commands.detail(self.db, self.ctx, source, follow=True)
        self.assertEqual((followed or {}).get("id"), target)
