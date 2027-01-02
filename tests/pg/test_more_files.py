"""The further files of a Work (#2376): upload, name, download, delete, the main file, rights, search and the merge."""

from __future__ import annotations

import io
import json
import uuid
from typing import Any, Optional
from unittest import mock
from urllib.parse import quote, urlencode

from backend.domain.annotations import operations as annotations
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command
from backend.domain.maintenance import bring_back
from backend.domain.processing import commands as processing
from backend.domain.works import merge, metadata, more_files, work_commands
from tests.pg.http_fixtures import Response
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.pg.test_pictures import BLUE, picture
from tests.pg.test_restore_commit import RestoreTestCase
from tests.pg.test_search_text import pdf_bytes
from tests.request_keys import test_key as key

ANY = "application/octet-stream"
PDF = "application/pdf"
TABLE = "No.;Ship\n112;Danica\n".encode()


class MoreFilesTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.scan = pdf_bytes("The old scan")
        self.work = self.create_pdf_work("Harbour books", "", "harbour scan.pdf", data=self.scan)["id"]
        self.main = self.shown()["primary_asset_id"]

    def shown(self, work: Optional[str] = None) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{work or self.work}"))

    def files(self, work: Optional[str] = None) -> list[dict[str, Any]]:
        return self.shown(work)["more_files"]["files"]

    def add(self, data: bytes = TABLE, name: str = "table-of-ships.csv", kind: str = ANY, *, upload: str = "",
            work: Optional[str] = None) -> Response:
        return self.call("POST", "/api/processing-items", body=data, content_type=kind, cookies=self.cookies,
                         epoch=self.library_epoch(), headers=[
                             ("Idempotency-Key", upload or uuid.uuid4().hex), ("PRKS-Filename", quote(name)),
                             ("PRKS-Work-Id", work or self.work)])

    def added(self, *args: Any, **more: Any) -> dict[str, Any]:
        self.ok(self.add(*args, **more), 201)
        return self.files(more.get("work"))[-1]

    def main_file(self, asset_id: str, instead_of: Optional[str], changed: Optional[int] = None, work: Optional[str] = None) -> Response:
        seen = self.shown(work)["more_files"]["changed"] if changed is None else changed
        return self.send("PUT", f"/api/works/{work or self.work}/main-file",
                         {"asset_id": asset_id, "instead_of": instead_of, "changed": seen})

    def remove(self, asset_id: str, changed: Optional[int] = None, made: Optional[str] = None) -> Response:
        now = self.shown()["more_files"]
        seen = now["changed"] if changed is None else changed
        made = made or next((one["made"] for one in now["files"] if one["asset_id"] == asset_id), "none")
        return self.send("DELETE", f"/api/works/{self.work}/files/{asset_id}?changed={seen}&made={made}")

    def rename(self, asset_id: str, name: Any, changed: Optional[int] = None) -> Response:
        seen = self.shown()["more_files"]["changed"] if changed is None else changed
        return self.send("PUT", f"/api/works/{self.work}/files/{asset_id}", {"name": name, "changed": seen})

    def test_an_added_file_belongs_to_its_source_and_never_waits(self) -> None:
        first = self.shown()["more_files"]["changed"]
        answer = self.ok(self.add(upload="once"), 201)
        self.assertEqual((answer["item"]["status"], answer["item"]["imported_work_id"]), ("imported", self.work))
        again = self.ok(self.add(upload="once"))
        self.assertEqual((again["created"], again["item"]["id"]), (False, answer["item"]["id"]))
        self.ok(self.add(picture(BLUE), "title page.jpg", "image/jpeg"), 201)
        self.ok(self.add(b"ID3\x04" + b"\0" * 60, "chapter 2.mp3", "audio/mpeg"), 201)
        shown = self.shown()
        self.assertGreater(shown["more_files"]["changed"], first)
        self.assertEqual([(one["name"], one["kind"], one["may_be_main"]) for one in shown["more_files"]["files"]],
                         [("table-of-ships.csv", "file", False), ("title page.jpg", "picture", False), ("chapter 2.mp3", "sound", True)])
        self.assertEqual(shown["more_files"]["files"][2]["recording"]["format"], "mp3")
        self.assertEqual((shown["primary_asset_id"], shown["source_kind"], shown["pictures"]), (self.main, "pdf", None))
        self.assertEqual(self.ok(self.get("/api/processing-items"))["items"], [])
        (row,) = self.ok(self.get("/api/works"))
        self.assertEqual((row["id"], row["more_file_count"]), (self.work, 3))

    def test_a_file_of_an_unknown_kind_is_only_saved(self) -> None:
        file = self.added(b"<script>alert(1)</script>", "../slides \"of\" the čalk.html")
        got = self.get(file["url"])
        self.assertEqual((got.status, got.raw), (200, b"<script>alert(1)</script>"))
        self.assertEqual((got.header("Content-Type"), got.header("X-Content-Type-Options")), ([ANY], ["nosniff"]))
        (disposition,) = got.header("Content-Disposition")
        self.assertTrue(disposition.startswith('attachment; filename="slides _of_ the _alk.html"'), disposition)
        self.assertIn("%C4%8Dalk.html", disposition)

    def test_only_a_work_takes_any_file(self) -> None:
        self.assertEqual(self.upload_pdf(TABLE, "table.csv", ANY, status=400)["code"], "VALIDATION_ERROR")
        for data in (b"", b"x"):
            with self.subTest(data=data):
                self.assertEqual(self.add(data).status, 201 if data else 415)
        self.assertEqual(self.add(work="W-" + "0" * 32).status, 409)
        self.assertEqual(self.add(b"no picture at all", "a.png", "image/png").status, 415)
        self.assertEqual(len(self.files()), 1)

    def test_a_source_holds_a_bounded_number_of_further_files(self) -> None:
        self.added()
        with mock.patch.object(more_files, "FILES_MAX", 2):
            self.added(name="second.csv")
            refused = self.add(name="third.csv")
            self.assertEqual((refused.status, refused.body["code"]), (409, "TOO_MANY_FILES"))
        self.assertEqual([one["name"] for one in self.files()], ["table-of-ships.csv", "second.csv"])

    def test_a_large_file_goes_up_in_parts(self) -> None:
        data = b"x" * 1000
        where = f"/api/file-uploads/one?offset=0&size={len(data)}&type={ANY}&generation={'a' * 32}"
        self.ok(self.call("PUT", where, body=data, content_type=ANY, cookies=self.cookies, epoch=self.library_epoch()))
        finish = {"size": len(data), "media_type": ANY, "filename": "data.sqlite", "generation": "a" * 32}
        self.ok(self.send("POST", "/api/file-uploads/one/finish", finish,
                          headers=[("Idempotency-Key", "large"), ("PRKS-Work-Id", self.work)]), 201)
        self.assertEqual([(one["name"], one["byte_size"]) for one in self.files()], [("data.sqlite", 1000)])

    def test_a_name_is_changed_and_a_file_deleted(self) -> None:
        file = self.added()
        renamed = self.ok(self.rename(file["asset_id"], "  Ships \n of 1891.csv "))
        self.assertEqual(renamed["files"][0]["name"], "Ships of 1891.csv")
        for name in (" ", "x" * 1025, 5):
            self.assertEqual(self.rename(file["asset_id"], name).status, 400)
        self.assertEqual(self.rename(self.main, "a").status, 404)
        stale = self.remove(file["asset_id"], changed=renamed["changed"] - 1)
        self.assertEqual((stale.status, stale.body["code"], len(stale.body["more_files"]["files"])), (409, "FILES_CHANGED", 1))
        gone = self.ok(self.remove(file["asset_id"]))
        self.assertEqual(gone["files"], [])
        self.assertEqual(self.ok(self.remove(file["asset_id"], changed=0)), gone)
        self.assertEqual(self.get(file["url"]).status, 404)
        # The file whose deletion was confirmed became the main one.
        self.assertEqual(self.refused(self.remove(self.main), 409)["code"], "FILES_CHANGED")
        self.assertEqual(self.shown()["primary_asset_id"], self.main)

    def test_a_rename_that_is_sent_again_never_undoes_a_later_name(self) -> None:
        file = self.added()["asset_id"]
        before = self.shown()["more_files"]["changed"]
        first = self.ok(self.rename(file, "first.csv"))
        self.assertEqual(self.ok(self.rename(file, "first.csv", before)), first)
        later = self.ok(self.rename(file, "later.csv"))
        refused = self.refused(self.rename(file, "first.csv", before), 409)
        self.assertEqual((refused["code"], refused["more_files"]), ("FILES_CHANGED", later))

    def test_a_delete_takes_only_the_highlights_and_passages_that_the_user_was_told_of(self) -> None:
        better = self.added(pdf_bytes("The better scan"), "better.pdf", PDF)["asset_id"]

        def mark(name: str) -> None:
            self.run_sql("INSERT INTO prks.annotations (library_id, asset_id, id, work_id, type)"
                         " SELECT library_id, id, %s, work_id, 'highlight' FROM prks.assets WHERE id = %s", (name, self.main))

        def capture(number: int) -> None:
            self.run_sql("INSERT INTO prks.passages (library_id, id, asset_id, work_id, page_index_start,"
                         " page_index_end, quote, geometry, capture_method)"
                         " SELECT library_id, %s, id, work_id, 0, 0, 'x', '[]', 'pdf_text' FROM prks.assets WHERE id = %s", (f"PS-{number:032X}", self.main))

        mark("one")
        capture(1)
        self.ok(self.main_file(better, self.main))
        for table, other in (("annotations", lambda: mark("two")), ("passages", lambda: capture(2))):
            with self.subTest(table=table):
                (seen,) = self.files()
                self.run_sql(f"DELETE FROM prks.{table}")
                other()
                (now,) = self.files()
                self.assertEqual((now["highlights"], now["passages"]), (seen["highlights"], seen["passages"]))
                self.assertEqual(self.refused(self.remove(self.main, made=seen["made"]), 409)["code"], "FILES_CHANGED")
        self.assertEqual(self.ok(self.remove(self.main))["files"], [])

    def test_a_citation_of_a_passage_of_a_deleted_file_keeps_the_work_and_the_pages(self) -> None:
        file = self.added(pdf_bytes("The better scan"), "better.pdf", PDF)["asset_id"]
        for number in (1, 2):
            self.run_sql("INSERT INTO prks.passages (library_id, id, asset_id, work_id, page_index_start,"
                         " page_index_end, quote, geometry, capture_method)"
                         " SELECT library_id, %s, id, work_id, 0, 0, 'x', '[]', 'pdf_text' FROM prks.assets WHERE id = %s", (f"PS-{number:032X}", file))
        for argument, numbers in (("A-" + "B" * 32, (1, 2)), ("A-" + "A" * 32, (2,))):
            self.run_sql("INSERT INTO prks.arguments (library_id, id, name, kind) SELECT library_id, %s, 'x', 'argument' FROM prks.works", (argument,))
            for number in numbers:
                self.run_sql("INSERT INTO prks.argument_sources (library_id, argument_id, order_index, work_id, pages, passage_id)"
                             " SELECT library_id, %s, %s, id, '7', %s FROM prks.works", (argument, number, f"PS-{number:032X}"))
        self.assertEqual(self.ok(self.remove(file))["files"], [])
        rows = self.run_sql("SELECT argument_id, pages, passage_id FROM prks.argument_sources ORDER BY argument_id")
        self.assertEqual([tuple(row.values()) for row in rows], [("A-" + "A" * 32, "7", None), ("A-" + "B" * 32, "7", None)])
        self.assertEqual(len(self.run_sql("SELECT 1 FROM prks.entity_revisions WHERE scope_type = 'argument-sources'")), 2)

    def test_a_better_scan_takes_the_place_of_the_file_and_the_highlights_stay_with_the_old_one(self) -> None:
        self.run_sql("INSERT INTO prks.annotations (library_id, asset_id, id, work_id, type, content, page_index, color, geometry)"
                     " SELECT library_id, id, 'mark-1', work_id, 'highlight', 'x', 0, '#ff0', '{}' FROM prks.assets WHERE id = %s", (self.main,))
        better = self.added(pdf_bytes("The better scan"), "better.pdf", "application/pdf")
        self.assertEqual(self.main_file(better["asset_id"], None).status, 409)
        before = self.shown()["more_files"]["changed"]
        now = self.ok(self.main_file(better["asset_id"], self.main))
        self.assertEqual([(one["asset_id"], one["name"], one["highlights"]) for one in now["files"]],
                         [(self.main, "harbour scan.pdf", 1)])
        shown = self.shown()
        self.assertEqual((shown["primary_asset_id"], shown["annotations"], shown["source_kind"]), (better["asset_id"], "[]", "pdf"))
        self.assertEqual(self.ok(self.main_file(better["asset_id"], self.main)), now)
        self.run_jobs()
        self.assertEqual(len(self.ok(self.get("/api/search?q=better&any=1"))), 1)
        self.assertEqual(self.ok(self.get("/api/search?q=old&any=1")), [])
        back = self.ok(self.main_file(self.main, better["asset_id"]))
        self.assertEqual([one["name"] for one in back["files"]], ["better.pdf"])
        late = self.main_file(better["asset_id"], self.main, changed=before)
        self.assertEqual((late.body["code"], self.shown()["primary_asset_id"]), ("FILES_CHANGED", self.main))
        self.assertIn("mark-1", self.shown()["annotations"])
        self.ok(self.main_file(better["asset_id"], self.main))
        self.assertEqual(self.ok(self.remove(self.main))["files"], [])
        self.assertEqual(self.sql("SELECT 1 FROM prks.annotations"), [])

    def test_a_highlight_that_waited_goes_to_the_file_on_which_it_was_made(self) -> None:
        better = self.added(pdf_bytes("The better scan"), "better.pdf", "application/pdf")["asset_id"]
        self.ok(self.main_file(better, self.main))
        mark = {"id": "mark-1", "type": 9, "contents": "", "pageIndex": 0, "color": "#ffcd45"}

        def write(run: Any) -> tuple[int, dict[str, Any]]:
            with self.acting() as ctx:
                return library_command(self.db, ctx, Capability.EDIT_LIBRARY, run)

        old = {"annotation_id": "mark-1", "asset_id": self.main}
        status, made = write(lambda scope: annotations.apply_create(scope, self.work, {**old, "annotation": mark}))
        self.assertEqual((status, made["main_file"]), (200, False))
        self.assertEqual((self.shown()["annotations"], self.files()[0]["highlights"]), ("[]", 1))
        saved = self.ok(self.get(f"/api/works/{self.work}/annotations-snapshot?asset_id={self.main}"))
        self.assertEqual(([one["id"] for one in saved["items"]], saved["canonical_annotation_set_revision"], saved["materialized_pdf_annotation_revision"]),
                         (["mark-1"], 1, 0))
        self.assertEqual(self.ok(self.get(f"/api/works/{self.work}/annotations-snapshot"))["items"], [])
        self.assertEqual(self.refused(self.get(f"/api/works/{self.work}/annotations-snapshot?asset_id=AS-none"), 404)["error"], "Work not found")
        self.assertEqual(write(lambda scope: annotations.apply_set(scope, self.work, {**old, "annotation": {**mark, "contents": "x"}}, 0))[0], 200)
        self.assertEqual(write(lambda scope: annotations.apply_delete(scope, self.work, old, 1))[0], 200)
        self.ok(self.remove(self.main))
        self.assertEqual(write(lambda scope: annotations.apply_create(scope, self.work, {**old, "annotation": mark}))[1]["code"], "ENTITY_NOT_FOUND")

    def test_a_late_list_of_the_old_file_never_replaces_the_highlights_of_the_new_one(self) -> None:
        better = self.added(pdf_bytes("The better scan"), "better.pdf", PDF)["asset_id"]

        def save(asset_id: str, *names: str) -> Response:
            return self.send("POST", f"/api/works/{self.work}/annotations", {
                "annotations_json": json.dumps([{"id": name, "type": 9, "contents": "", "pageIndex": 0} for name in names]),
                "canonical_annotation_set_revision": 1 if len(names) > 1 else 0, "asset_id": asset_id})

        self.ok(save(self.main, "old"))
        self.ok(self.main_file(better, self.main))
        self.ok(save(better, "new"))
        self.assertEqual(self.refused(save(self.main, "old", "late"), 409)["code"], "ANNOTATION_DOCUMENT_REPLACED")
        self.assertEqual([one["id"] for one in json.loads(self.shown()["annotations"])], ["new"])
        self.ok(save(better, "new", "next"))

    def test_a_cover_page_chosen_on_the_old_file_never_reaches_the_new_one(self) -> None:
        better = self.added(pdf_bytes("The better scan"), "better.pdf", PDF)["asset_id"]

        def choose(page: str, base: int) -> int:
            with self.acting() as ctx:
                return library_command(self.db, ctx, Capability.EDIT_LIBRARY, lambda scope: metadata.apply_field_operation(
                    scope, self.work, "thumb_page", page, base))[0]

        def revision() -> int:
            with self.acting() as ctx:
                state = library_command(self.db, ctx, Capability.EDIT_LIBRARY, lambda scope: metadata.field_state(scope, self.work))
            assert state is not None
            return state["fields"]["thumb_page"]["revision"]

        before = revision()
        self.ok(self.main_file(better, self.main))
        self.assertEqual((choose("3", before), self.shown()["thumb_page"]), (409, None))
        self.assertEqual((choose("2", revision()), self.shown()["thumb_page"]), (200, 2))

    def test_a_late_render_of_the_old_file_never_lands_in_a_copy_of_it(self) -> None:
        copy = self.added(self.scan, "copy.pdf", PDF)["asset_id"]

        def seen() -> dict[str, Any]:
            return self.ok(self.get(f"/api/works/{self.work}/annotations-snapshot"))

        def render(asset_id: str) -> Response:
            return self.call("POST", f"/api/works/{self.work}/pdf?" + urlencode({
                "materialized_annotation_set_revision": 0, "asset_id": asset_id, "source_sha256": seen()["source_sha256"]}),
                body=pdf_bytes("Drawn on"), content_type=PDF, cookies=self.cookies, epoch=self.library_epoch())

        before = seen()
        self.ok(self.main_file(copy, self.main))
        self.assertEqual(seen()["source_sha256"], before["source_sha256"])
        shown = self.shown()["file_path"]
        self.assertEqual(self.refused(render(self.main), 409)["code"], "ANNOTATION_DOCUMENT_REPLACED")
        body = {"viewer_annotations": [], "asset_id": self.main, "source_sha256": before["source_sha256"]}
        self.assertEqual(self.refused(self.send("POST", f"/api/works/{self.work}/annotations/adopt", body), 409)["code"],
                         "ANNOTATION_DOCUMENT_REPLACED")
        self.assertEqual(self.shown()["file_path"], shown)
        self.ok(render(copy))

    def test_only_one_file_changes_places_with_one_file(self) -> None:
        table = self.added()
        refused = self.main_file(table["asset_id"], self.main)
        self.assertEqual((refused.status, refused.body["code"]), (400, "NOT_A_MAIN_FILE"))
        entry = self.create_work("Only the entry")["id"]
        sound = self.added(b"ID3\x04" + b"\0" * 60, "talk.mp3", "audio/mpeg", work=entry)
        self.assertIsNone(self.shown(entry)["primary_asset_id"])
        self.ok(self.main_file(sound["asset_id"], None, work=entry))
        shown = self.shown(entry)
        self.assertEqual((shown["source_kind"], shown["more_files"]["files"]), ("audio", []))

    def test_each_member_goes_on_where_they_stopped_in_a_further_recording(self) -> None:
        sound = self.added(b"ID3\x04" + b"\0" * 60, "talk.mp3", "audio/mpeg")["asset_id"]
        self.assertIsNone(self.files()[0]["reading_place"])
        me = self.ok(self.get("/api/session"))["user"]["id"]
        kept = self.ok(self.send("PUT", f"/api/assets/{sound}/reading-place", {"page": 121, "age_ms": 0, "user_id": me}))
        self.assertEqual((kept["page"], self.files()[0]["reading_place"]), (121, kept))
        self.user("Reader", library=self.lib, role="reader")
        self.cookies = self.session_cookie("Reader")
        self.assertIsNone(self.files()[0]["reading_place"])

    def test_a_reader_sees_and_saves_and_changes_nothing(self) -> None:
        file = self.added()
        self.user("Reader", library=self.lib, role="reader")
        self.cookies = self.session_cookie("Reader")
        self.assertEqual(self.get(self.files()[0]["url"]).raw, TABLE)
        for answer in (self.add(), self.rename(file["asset_id"], "a"), self.remove(file["asset_id"]),
                       self.main_file(file["asset_id"], self.main)):
            self.assertEqual(answer.status, 403)

    def test_deleting_the_source_deletes_its_files(self) -> None:
        file = self.added()
        self.ok(self.send("DELETE", f"/api/works/{self.work}"))
        self.assertEqual(self.get(file["url"]).status, 404)
        self.assertEqual(self.sql("SELECT 1 FROM prks.assets"), [])

    def test_a_merge_brings_the_files_of_both(self) -> None:
        self.added()
        other = self.create_work("The same book")["id"]
        moved = self.added(name="slides.pptx", work=other)
        before = self.shown()["more_files"]["changed"]
        with self.acting() as ctx:
            plan = work_commands.merge_preview(self.db, ctx, other, self.work)
            work_commands.merge_works(self.db, ctx, other, self.work, plan["plan_token"],
                                      {name: "target" for name in plan["choices"]}, key("POST /api/works/{work_id}/merge"))
        now = self.shown()["more_files"]
        self.assertEqual([one["name"] for one in now["files"]], ["table-of-ships.csv", "slides.pptx"])
        self.assertGreater(now["changed"], before)
        self.ok(self.remove(moved["asset_id"]))

    def test_a_cited_pdf_that_took_the_place_of_a_player_becomes_the_main_file_after_a_merge(self) -> None:
        other = self.create_pdf_work("The same book", "", "harbour copy.pdf", data=pdf_bytes("A copy"))["id"]
        saved, player = self.shown(other)["primary_asset_id"], f"AS-{uuid.uuid4().hex.upper()}"
        self.sql("INSERT INTO prks.assets (library_id, id, work_id, manifestation_id, kind, provider, provider_id, url) "
                 "SELECT library_id, %s, work_id, manifestation_id, 'external_stream', 'internet_archive', 'harbour', "
                 "'https://archive.org/details/harbour' FROM prks.assets WHERE id = %s", (player, saved))
        self.sql("UPDATE prks.assets SET supersedes_asset_id = %s WHERE id = %s", (player, saved))
        newer = self.added(pdf_bytes("A better copy"), "better.pdf", PDF, work=other)
        self.ok(self.main_file(newer["asset_id"], saved, work=other))
        with self.acting() as ctx:
            plan = work_commands.merge_preview(self.db, ctx, other, self.work)
            work_commands.merge_works(self.db, ctx, other, self.work, plan["plan_token"],
                                      {name: "target" for name in plan["choices"]}, key("POST /api/works/{work_id}/merge"))
        passage, argument = f"PS-{1:032X}", "A-" + "A" * 32
        self.run_sql("INSERT INTO prks.passages (library_id, id, asset_id, work_id, page_index_start, page_index_end, quote, geometry, capture_method)"
                     " SELECT library_id, %s, id, work_id, 0, 0, 'x', '[]', 'pdf_text' FROM prks.assets WHERE id = %s", (passage, saved))
        self.run_sql("INSERT INTO prks.arguments (library_id, id, name, kind) SELECT library_id, %s, 'x', 'argument' FROM prks.works", (argument,))
        self.run_sql("INSERT INTO prks.argument_sources (library_id, argument_id, order_index, work_id, manifestation_id, pages, passage_id)"
                     " SELECT library_id, %s, 0, work_id, manifestation_id, '7', %s FROM prks.assets WHERE id = %s", (argument, passage, saved))
        self.ok(self.main_file(saved, self.main))
        self.assertEqual(self.shown()["primary_asset_id"], saved)
        cited = self.sql("SELECT s.manifestation_id AS cited, a.manifestation_id AS held FROM prks.argument_sources s, prks.assets a WHERE a.id = %s", (saved,))
        self.assertEqual(cited[0]["cited"], cited[0]["held"])
        self.assertEqual(len(self.run_sql("SELECT 1 FROM prks.entity_revisions WHERE scope_type = 'argument-sources'")), 1)
        self.assertEqual(self.sql("SELECT supersedes_asset_id FROM prks.assets WHERE id = %s", (saved,)),
                         [{"supersedes_asset_id": player}])

    def test_a_merge_never_makes_more_files_than_a_source_holds(self) -> None:
        self.added()
        other = self.create_work("The same book")["id"]
        self.added(name="slides.pptx", work=other)
        with self.acting() as ctx, mock.patch.object(more_files, "FILES_MAX", 2):
            plan = work_commands.merge_preview(self.db, ctx, other, self.work)
            self.assertEqual(plan["blocked"], [])
        with self.acting() as ctx, mock.patch.object(more_files, "FILES_MAX", 1):
            self.assertEqual(work_commands.merge_preview(self.db, ctx, other, self.work)["blocked"], ["TOO_MANY_FILES"])
            with self.assertRaises(merge.MergeRefused) as caught:
                work_commands.merge_works(self.db, ctx, other, self.work, plan["plan_token"],
                                          {name: "target" for name in plan["choices"]}, key("POST /api/works/{work_id}/merge"))
        self.assertEqual(caught.exception.result["code"], "MERGE_BLOCKED")
        self.assertEqual((len(self.files()), len(self.files(other))), (1, 1))


class SavedMoreFilesTests(RestoreTestCase):
    def test_a_backup_holds_them_and_a_deleted_work_comes_back_with_them(self) -> None:
        work = self.create(self.put(b"%PDF-1.4 a book"))
        processing.upload(self.db, self.ctx, self.objects, upload_key="table", filename="ships.csv", body=io.BytesIO(TABLE),
                          content_length=len(TABLE), max_bytes=1000, media_format="bin", work_id=work)
        before = self.files(work)
        archive = self.backup()
        work_commands.delete(self.db, self.ctx, work)
        bring_back.bring_back(self.db, self.ctx, self.objects, archive.path, [("work", work)], staging_dir=self.staging_dir)
        self.assertEqual(self.files(work), before)
        self.restore(archive.path)
        self.assertEqual(self.files(work), before)
        self.assertEqual([one["name"] for one in before], ["ships.csv"])

    def files(self, work: str) -> list[dict[str, Any]]:
        found = work_commands.detail(self.db, self.ctx, work)
        assert found is not None
        return found["more_files"]["files"]
