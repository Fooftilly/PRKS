"""Works, Folders, People and settings over HTTP on the PostgreSQL Library (PG-C2 #641).

The first block of ``tests/test_server_api.py``, served from PostgreSQL:
request ids on success and on an internal error, the client error log, the
settings, the Work, Folder, Person and Person Group routes, and the create
route's refusals. A create refused or failed inside its transaction leaves
no Work, filing, text or role, and an upload's bytes are left to the orphan
sweep (§11.2), never removed by the request.
"""

from __future__ import annotations

import os
import threading
import time
from datetime import timedelta
from typing import Any
from unittest import mock
from urllib.parse import quote

import psycopg

from backend.api import folders as folders_api
from backend.api import playlists as playlists_api
from backend.api import work_roles as work_roles_api
from backend.domain.maintenance import consistency
from backend.domain.works import work_commands
from tests.pg.server_api_fixtures import ServerApiTestCase
from backend.domain.organization import folder_commands
from tests.acting_context import current_context
from backend.domain.identity.library_scope import library_query
from backend.db.errors import LockTimeoutError
from backend.domain.organization import folders
from backend.domain.people import roles
from backend.storage.objects import LocalFilesystemStorage
from tests import works_fixtures
from tests.narrowing import require


class RequestIdTests(ServerApiTestCase):
    def test_a_read_carries_a_request_id(self) -> None:
        res = self.get("/api/works")
        self.assertEqual(self.ok(res), [])
        self.assertTrue(res.header("X-Request-ID")[0].strip())

    def test_an_internal_error_names_its_request_id(self) -> None:
        with mock.patch.object(work_commands, "catalog", side_effect=RuntimeError("boom")):
            res = self.get("/api/works")
        self.assertEqual(res.status, 500, res.raw)
        request_id = res.header("X-Request-ID")[0].strip()
        self.assertTrue(request_id)
        self.assertEqual(res.body, {"error": "internal_error", "request_id": request_id})

    def test_the_client_error_log_takes_an_object_only(self) -> None:
        payload = {"kind": "window_error", "error_name": "TypeError", "source": "app.js", "line": 10,
                   "column": 2, "request_id": "abc123"}
        res = self.send("POST", "/api/client-errors", payload)
        body = self.ok(res)
        self.assertEqual(body.get("status"), "logged")
        self.assertTrue(body.get("request_id", "").strip())
        self.assertTrue(res.header("X-Request-ID")[0].strip())
        self.assertIn("error", self.refused(self.send("POST", "/api/client-errors", ["window_error"]), 400))


class SettingsTests(ServerApiTestCase):
    def test_annotation_author_and_bibtex_fields_are_patched_and_read_back(self) -> None:
        settings = self.ok(self.get("/api/settings"))
        self.assertEqual(settings["annotation_author"], "")
        self.assertTrue(settings["bibtex_export_fields"].get("abstract"))
        out = self.ok(self.send("PATCH", "/api/settings", {"annotation_author": "Shared Author"}))
        self.assertEqual(out["annotation_author"], "Shared Author")
        self.assertTrue(out["bibtex_export_fields"]["abstract"])
        out = self.ok(self.send("PATCH", "/api/settings", {"bibtex_export_fields": {"abstract": False, "isbn": False}}))
        self.assertFalse(out["bibtex_export_fields"]["abstract"])
        self.assertFalse(out["bibtex_export_fields"]["isbn"])
        self.assertTrue(out["bibtex_export_fields"]["year"])
        again = self.ok(self.get("/api/settings"))
        self.assertEqual(again["annotation_author"], "Shared Author")
        self.assertFalse(again["bibtex_export_fields"]["abstract"])
        self.assertFalse(again["bibtex_export_fields"]["isbn"])

    def test_the_citation_style_defaults_to_apa_and_only_a_shipped_style_is_kept(self) -> None:
        self.assertEqual(self.ok(self.get("/api/settings"))["citation_style"], "apa")
        out = self.ok(self.send("PATCH", "/api/settings", {"citation_style": "ieee"}))
        self.assertEqual(out["citation_style"], "ieee")
        for refused in ("harvard1", "", None, ["apa"]):
            with self.subTest(style=refused):
                body = self.refused(self.send("PATCH", "/api/settings", {"citation_style": refused}), 400)
                self.assertEqual(body["error"], "Unknown citation style.")
        self.assertEqual(self.ok(self.get("/api/settings"))["citation_style"], "ieee")


class WorkRouteTests(ServerApiTestCase):
    def test_create_get_patch_and_delete(self) -> None:
        work = self.create_work("API Test Work", status="Not Started")
        self.assertEqual(self.ok(self.get(f"/api/works/{work['id']}"))["title"], "API Test Work")
        self.ok(self.send("PATCH", f"/api/works/{work['id']}", {"title": "Patched Status", "status": "Completed"}))
        self.ok(self.send("PATCH", f"/api/works/{work['id']}", {"private_notes": "Thesis ch. 3 — check with Mark"}))
        single = self.ok(self.get(f"/api/works/{work['id']}"))
        self.assertEqual((single["title"], single["status"]), ("Patched Status", "Completed"))
        self.assertEqual(single["private_notes"], "Thesis ch. 3 — check with Mark")
        self.assertEqual(self.ok(self.send("DELETE", f"/api/works/{work['id']}")), {"status": "deleted"})
        self.assertEqual(self.get(f"/api/works/{work['id']}").status, 404)

    def test_a_work_keeps_its_own_citation_style_or_the_library_default(self) -> None:
        work = self.create_work("Styled Work")
        self.assertEqual(self.ok(self.get(f"/api/works/{work['id']}"))["citation_style"], "")
        self.ok(self.send("PATCH", f"/api/works/{work['id']}", {"citation_style": "ieee"}))
        self.assertEqual(self.ok(self.get(f"/api/works/{work['id']}"))["citation_style"], "ieee")
        self.refused(self.send("PATCH", f"/api/works/{work['id']}", {"citation_style": "harvard1"}), 400)
        self.assertEqual(self.ok(self.get(f"/api/works/{work['id']}"))["citation_style"], "ieee")
        self.ok(self.send("PATCH", f"/api/works/{work['id']}", {"citation_style": ""}))
        self.assertEqual(self.ok(self.get(f"/api/works/{work['id']}"))["citation_style"], "")

    def test_the_delete_route_leaves_no_row_of_the_work_and_a_consistent_library(self) -> None:
        work = self.create_work("Route Delete", **self.upload_fields("Route delete text.", "route.pdf"))
        self.run_jobs()
        self.assertEqual(self.ok(self.send("DELETE", f"/api/works/{work['id']}")), {"status": "deleted"})
        self.assertEqual(consistency.check(self.db, self.lib).confirmed, ())
        self.run_jobs()
        self.assertEqual(consistency.check(self.db, self.lib), consistency.Report(()))
        self.assertEqual(self.sql("SELECT 1 FROM prks.works WHERE id = %s", (work["id"],)), [])
        for table in ("prks.manifestations", "derived.work_search"):
            self.assertEqual(self.sql(f"SELECT 1 FROM {table} WHERE work_id = %s", (work["id"],)), [], table)

    def test_deleting_a_missing_work_is_a_clean_no_op(self) -> None:
        self.assertEqual(self.ok(self.send("DELETE", "/api/works/W-DOESNOTEXIST")), {"status": "deleted"})


class FolderRouteTests(ServerApiTestCase):
    def folder(self, title: str, **fields: Any) -> str:
        return self.ok(self.send("POST", "/api/folders", {"title": title, "description": "", **fields}))["id"]

    def test_create_and_patch_private_notes(self) -> None:
        folder_id = self.folder("API Folder", description="Folder desc")
        self.ok(self.send("PATCH", f"/api/folders/{folder_id}", {"private_notes": "Literature review bucket"}))
        self.assertEqual(self.ok(self.get(f"/api/folders/{folder_id}"))["private_notes"], "Literature review bucket")

    def test_a_duplicate_name_is_a_conflict_whatever_its_case(self) -> None:
        self.folder("Dup Folder API")
        body = self.refused(self.send("POST", "/api/folders", {"title": "dup folder api", "description": "x"}), 409)
        self.assertIn("error", body)

    def test_a_subfolder_names_its_parent_and_a_cycle_is_refused(self) -> None:
        root = self.folder("Hierarchy Root")
        child = self.folder("Hierarchy Child", parent_id=root)
        grand = self.folder("Hierarchy Grand", parent_id=child)
        self.assertEqual(self.ok(self.get(f"/api/folders/{quote(child)}"))["parent_id"], root)
        self.refused(self.send("PATCH", f"/api/folders/{quote(root)}", {"parent_id": grand}), 400)
        self.ok(self.send("PATCH", f"/api/folders/{quote(child)}", {"parent_id": None}))
        self.assertIsNone(self.ok(self.get(f"/api/folders/{quote(child)}"))["parent_id"])


class CreateRefusalTests(ServerApiTestCase):
    def assert_no_work(self, title: str) -> None:
        self.assertNotIn(title, self.titles())
        self.assertEqual(self.sql("SELECT id FROM prks.works WHERE title = %s", (title,)), [])

    def test_a_missing_folder_is_refused_before_anything_is_stored(self) -> None:
        objects = self.sql("SELECT count(*) AS n FROM prks.assets")
        res = self.send("POST", "/api/works", {"title": "Stale Folder Work", "folder_id": "F-does-not-exist",
                                              **self.upload_fields("Stale folder body", "stale_folder.pdf")})
        body = self.refused(res, 404)
        self.assertEqual(body["code"], "FOLDER_NOT_FOUND")
        self.assertIn("folder", body["error"].lower())
        self.assert_no_work("Stale Folder Work")
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.assets"), objects)

    def test_the_domain_refuses_filing_into_a_missing_folder_or_a_missing_work(self) -> None:
        folder = self.ok(self.send("POST", "/api/folders", {"title": "Filing Target", "description": ""}))["id"]
        with self.acting():
            work_id = works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "Race Filing Work")  # not filed anywhere yet
            with self.assertRaisesRegex(ValueError, "no longer exists"):
                folder_commands.file_work(self.facade.database, current_context(), "F-does-not-exist", work_id)
            with self.assertRaisesRegex(ValueError, "file no longer exists"):
                folder_commands.file_work(self.facade.database, current_context(), folder, "W-gone")

    def test_an_unknown_person_is_refused_before_anything_is_stored(self) -> None:
        res = self.send("POST", "/api/works", {"title": "Unknown Person Work",
                                              "roles": [{"person_id": "P-not-yet-synced", "role_type": "Author"}],
                                              **self.upload_fields("Unknown person body", "unknown.pdf")})
        self.assertEqual(self.refused(res, 409)["code"], "PERSON_NOT_FOUND")
        self.assert_no_work("Unknown Person Work")
        self.assertEqual(self.sql("SELECT id FROM prks.assets"), [])

    def test_a_person_deleted_after_the_check_leaves_no_work_and_no_alias(self) -> None:
        person = self.ok(self.send("POST", "/api/persons", {"first_name": "Alias", "last_name": "Keeper"}))["id"]
        before = self.ok(self.get(f"/api/persons/{person}"))
        with mock.patch.object(work_roles_api, "missing_initial_person_ids", return_value=[]):
            res = self.send("POST", "/api/works", {
                "title": "Alias Rollback Work",
                "roles": [{"person_id": person, "role_type": "Author", "credit_name": "A. Keeper"},
                          {"person_id": "P-deleted-meanwhile", "role_type": "Editor"}],
                **self.upload_fields("Alias rollback body", "alias.pdf")})
        self.assertEqual(self.refused(res, 409)["code"], "PERSON_NOT_FOUND")
        self.assert_no_work("Alias Rollback Work")
        after = self.ok(self.get(f"/api/persons/{person}"))
        self.assertEqual(after.get("aliases"), before.get("aliases"))
        self.assertEqual(after.get("revision"), before.get("revision"))

    def test_refused_roles_leave_the_playlist_untouched(self) -> None:
        playlist = self.ok(self.send("POST", "/api/playlists", {"title": "Untouched"}))["id"]
        state = ("SELECT p.updated_at, count(i.work_id) AS items FROM prks.playlists p "
                 "LEFT JOIN prks.playlist_items i ON i.playlist_id = p.id WHERE p.id = %s GROUP BY p.updated_at")
        before = self.sql(state, (playlist,))
        with (mock.patch.object(work_roles_api, "missing_initial_person_ids", return_value=[]),
              mock.patch.object(playlists_api, "add_item", wraps=playlists_api.add_item) as attach):
            res = self.send("POST", "/api/works", {
                "title": "Playlist Race Work", "playlist_id": playlist,
                "roles": [{"person_id": "P-deleted-meanwhile", "role_type": "Author"}]})
        self.refused(res, 409)
        attach.assert_not_called()
        self.assertEqual(self.sql(state, (playlist,)), before)
        self.assert_no_work("Playlist Race Work")


    def test_a_refused_create_never_claims_a_pdf_it_only_adopted(self) -> None:
        """A refused create that adopted an existing managed PDF records no cleanup claim for it."""
        def adopted(name: str) -> tuple[str, str]:
            """Another Work's content URL and the stored file it reads."""
            assert self.storage is not None
            owner = self.create_work("Owner of " + name, **self.upload_fields("adopted", name))
            url = self.ok(self.get(f"/api/works/{owner['id']}"))["file_path"]
            return url, os.path.join(self.storage.pdfs_dir, self.stored_name(url))

        role_url, role_pdf = adopted("adopt-then-role-race.pdf")
        with mock.patch.object(work_roles_api, "missing_initial_person_ids", return_value=[]):
            res = self.send("POST", "/api/works", {
                "title": "Adopt Role Race", "file_path": role_url,
                "roles": [{"person_id": "P-deleted-meanwhile", "role_type": "Author"}]})
        self.refused(res, 409)
        folder = self.ok(self.send("POST", "/api/folders", {"title": "Adopt Folder Race", "description": ""}))["id"]
        self.ok(self.send("DELETE", f"/api/folders/{folder}"))
        folder_url, folder_pdf = adopted("adopt-then-folder-race.pdf")
        with mock.patch.object(folders_api, "exists", return_value=True):
            res = self.send("POST", "/api/works", {"title": "Adopt Folder Race", "folder_id": folder,
                                                  "file_path": folder_url})
        self.refused(res, 409)
        for title, path in (("Adopt Role Race", role_pdf), ("Adopt Folder Race", folder_pdf)):
            with self.subTest(title=title):
                self.assert_no_work(title)
                self.assertTrue(os.path.isfile(path))
        self.assertEqual(self.sql("SELECT name FROM prks.object_cleanup_claims"), [])


class AtomicCreateTests(ServerApiTestCase):
    """A create that fails after the Work row is written leaves nothing behind (#1540)."""

    def person(self, first: str, last: str) -> str:
        return self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": last}))["id"]

    def folder(self, title: str) -> str:
        return self.ok(self.send("POST", "/api/folders", {"title": title, "description": ""}))["id"]

    def library_rows(self) -> dict[str, Any]:
        return {table: self.sql(f"SELECT count(*) AS n FROM {table}")[0]["n"]
                for table in ("prks.works", "prks.manifestations", "prks.assets", "prks.folder_files",
                              "prks.roles", "derived.work_search")}

    def assert_unchanged(self, before: dict[str, Any], title: str) -> None:
        self.assertEqual(self.library_rows(), before)
        self.assertEqual(self.sql("SELECT id FROM prks.works WHERE title = %s", (title,)), [])

    def assert_orphans_are_swept(self) -> None:
        from backend.domain.objects import lifecycle

        objects = LocalFilesystemStorage.for_config(require(self.storage))
        self.assertGreater(lifecycle.sweep(self.db, objects, grace=timedelta(0), now=time.time() + 60), 0)

    def filed_in(self, work_id: str) -> list[str]:
        return [row["folder_id"] for row in self.sql(
            "SELECT folder_id FROM prks.folder_files WHERE work_id = %s", (work_id,))]

    def test_a_folder_lock_timeout_leaves_no_work_and_the_retry_creates_one(self) -> None:
        folder = self.folder("Locked Target")
        before = self.library_rows()
        body = {"title": "Lock Timeout Work", "folder_id": folder,
                **self.upload_fields("Lock timeout body", "lock_timeout.pdf")}
        with psycopg.connect(self.harness.fixture_conninfo(self.name)) as blocker:
            blocker.execute("BEGIN")
            blocker.execute("SELECT 1 FROM prks.folders WHERE id = %s FOR UPDATE", (folder,))
            res = self.send("POST", "/api/works", body)
            blocker.execute("ROLLBACK")
        self.assertEqual(self.refused(res, 503)["code"], "LOCK_TIMEOUT")
        self.assert_unchanged(before, "Lock Timeout Work")
        self.assert_orphans_are_swept()
        work = self.create_work(**body)
        self.assertEqual([row["id"] for row in self.sql(
            "SELECT id FROM prks.works WHERE title = %s", ("Lock Timeout Work",))], [work["id"]])
        self.assertEqual(self.filed_in(work["id"]), [folder])

    def test_a_database_failure_while_filing_rolls_back_the_create(self) -> None:
        before = self.library_rows()
        with mock.patch.object(folders, "set_work_folder", side_effect=LockTimeoutError()):
            res = self.send("POST", "/api/works", {
                "title": "Filing Failure Work", **self.upload_fields("Filing failure body", "filing.pdf")})
        self.assertEqual(self.refused(res, 503)["code"], "LOCK_TIMEOUT")
        self.assert_unchanged(before, "Filing Failure Work")
        self.assertEqual(self.sql("SELECT asset_id FROM derived.asset_text"), [])

    def test_a_database_failure_while_crediting_rolls_back_the_filing_and_the_aliases(self) -> None:
        folder = self.folder("Credit Target")
        person = self.person("Rolled", "Back")
        before_person = self.ok(self.get(f"/api/persons/{person}"))
        before = self.library_rows()
        with mock.patch.object(roles, "insert_initial_roles", side_effect=LockTimeoutError()):
            res = self.send("POST", "/api/works", {
                "title": "Credit Failure Work", "folder_id": folder,
                "roles": [{"person_id": person, "role_type": "Author", "credit_name": "R. Back"}],
                **self.upload_fields("Credit failure body", "credit.pdf")})
        self.assertEqual(self.refused(res, 503)["code"], "LOCK_TIMEOUT")
        self.assert_unchanged(before, "Credit Failure Work")
        after_person = self.ok(self.get(f"/api/persons/{person}"))
        self.assertEqual((after_person.get("aliases"), after_person.get("revision")),
                         (before_person.get("aliases"), before_person.get("revision")))
        self.assert_orphans_are_swept()

    def test_a_folder_deleted_after_the_check_refuses_the_create(self) -> None:
        folder = self.folder("Deleted Meanwhile")
        self.ok(self.send("DELETE", f"/api/folders/{folder}"))
        before = self.library_rows()
        with mock.patch.object(folders_api, "exists", return_value=True):
            res = self.send("POST", "/api/works", {"title": "Late Folder Work", "folder_id": folder,
                                                  **self.upload_fields("Late folder body", "late.pdf")})
        self.assertEqual(self.refused(res, 409)["error"], "The selected folder no longer exists.")
        self.assert_unchanged(before, "Late Folder Work")

    def test_concurrent_creates_with_no_folder_share_one_uncategorized(self) -> None:
        person = self.person("Shared", "Author")
        barrier = threading.Barrier(4)
        results: list[Any] = []

        def create(n: int) -> None:
            barrier.wait()
            results.append(self.send("POST", "/api/works", {
                "title": f"Concurrent {n}",
                "roles": [{"person_id": person, "role_type": "Author", "credit_name": f"S. Author {n}"}]}))

        threads = [threading.Thread(target=create, args=(n,)) for n in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(60)
        ids = [self.ok(res)["id"] for res in results]
        self.assertEqual(len(ids), 4)
        uncategorized = self.sql("SELECT id FROM prks.folders WHERE title = 'Uncategorized'")
        self.assertEqual(len(uncategorized), 1)
        for work_id in ids:
            self.assertEqual(self.filed_in(work_id), [uncategorized[0]["id"]])
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.roles WHERE person_id = %s",
                                  (person,))[0]["n"], 4)

    def test_filing_at_create_advances_the_work_folder_revision(self) -> None:
        folder = self.folder("Filing Revision")
        work = self.create_work("Filed Revision Work", folder_id=folder)
        self.assertEqual(self.ok(self.get(f"/api/works/{work['id']}/folder-state")),
                         {"work_id": work["id"], "folder_id": folder, "revision": 1})


class InitialRoleTests(ServerApiTestCase):
    def person(self, first: str, last: str) -> str:
        return self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": last}))["id"]

    def test_valid_roles_keep_their_order_and_promote_the_credit(self) -> None:
        a, b = self.person("Order", "First"), self.person("Order", "Second")
        work = self.create_work("Initial Roles Work", roles=[
            {"person_id": a, "role_type": "Author", "credit_name": "O. First"},
            {"person_id": b, "role_type": "Author"},
            {"person_id": b, "role_type": "Author"},
            {"person_id": a, "role_type": "not-a-role"},
        ])
        with self.acting():
            stored = library_query(self.facade.database, current_context(), lambda scope: roles.work_roles(scope, work["id"]))
        self.assertEqual([(r["id"], r["role_type"]) for r in stored], [(a, "Author"), (b, "Author")])
        self.assertEqual(stored[0]["credit_name"], "O. First")
        self.assertIn("O. First", self.ok(self.get(f"/api/persons/{a}")).get("aliases") or "")

    def test_roles_the_create_would_skip_do_not_block_it(self) -> None:
        work = self.create_work("Skipped Roles Work", roles=[
            {"person_id": "P-unknown-untyped"}, {"person_id": "P-unknown-bad-type", "role_type": "not-a-role"}])
        with self.acting():
            self.assertEqual(library_query(self.facade.database, current_context(), lambda scope: roles.work_roles(scope, work["id"])), [])


class PersonRouteTests(ServerApiTestCase):
    def person(self, first: str, last: str) -> str:
        return self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": last}))["id"]

    def test_links_are_patched_and_read_back(self) -> None:
        person = self.person("Test", "Philosopher")
        self.ok(self.send("PATCH", f"/api/persons/{person}", {
            "link_wikipedia": "https://en.wikipedia.org/wiki/Test", "link_iep": "https://iep.utm.edu/test/"}))
        read = self.ok(self.get(f"/api/persons/{person}"))
        self.assertEqual(read["link_wikipedia"], "https://en.wikipedia.org/wiki/Test")
        self.assertEqual(read["link_iep"], "https://iep.utm.edu/test/")

    def test_an_unlinked_person_is_deleted_and_a_linked_one_is_a_conflict(self) -> None:
        free = self.person("Delete", "Allowed")
        self.assertEqual(self.ok(self.send("DELETE", f"/api/persons/{quote(free)}"))["status"], "deleted")
        self.assertEqual(self.get(f"/api/persons/{quote(free)}").status, 404)
        linked = self.person("Delete", "Blocked")
        work = self.create_work("Linked Work")
        self.ok(self.send("POST", "/api/roles", {"person_id": linked, "work_id": work["id"], "role_type": "Author"}))
        self.assertIn("error", self.refused(self.send("DELETE", f"/api/persons/{quote(linked)}"), 409))
        self.assertEqual(self.get(f"/api/persons/{quote(linked)}").status, 200)

    def test_person_groups_and_their_members(self) -> None:
        root = self.ok(self.send("POST", "/api/person-groups", {"name": "Root Group"}))["id"]
        child = self.ok(self.send("POST", "/api/person-groups", {"name": "Child Group", "parent_id": root}))["id"]
        self.assertEqual(len(self.ok(self.get("/api/person-groups"))), 2)
        person = self.person("A", "Member")
        self.ok(self.send("POST", f"/api/person-groups/{child}/members", {"person_id": person}))
        self.assertEqual(len(self.ok(self.get(f"/api/person-groups/{child}"))["members"]), 1)
        self.ok(self.send("PATCH", f"/api/persons/{person}", {"group_ids": [root]}))
        self.assertEqual(len(self.ok(self.get(f"/api/person-groups/{child}"))["members"]), 0)
        self.assertEqual(len(self.ok(self.get(f"/api/person-groups/{root}"))["members"]), 1)
