"""Passkeys, recovery codes and step-up over HTTP (#1782 part 2)."""

from __future__ import annotations

import errno
import json
import os
import shutil
import tempfile
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Optional
from unittest import mock

from backend.domain.maintenance import backup, staged
from backend.domain.maintenance import jobs as backup_jobs
from backend.domain.objects import jobs as object_jobs

from backend.domain.identity.web_start import AuthMode
from tests.pg.http_fixtures import HttpAuthTestCase
from tests.software_authenticator import SoftwareAuthenticator, b64url

PASSKEYS = "/api/account/passkeys"
STEP_UP = "/api/account/step-up"
NOTICES = "/api/account/notices"
MEMBERS = "/api/members"


class HttpAccountFactorsTests(HttpAuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()
        self.cookies = self.session_cookie()

    def send(self, method: str, path: str, body: Any = None, *, cookies: Optional[dict[str, str]] = None) -> Any:
        epoch = self.library_epoch() if method != "GET" and not path.startswith("/api/account/") else None
        return self.call(method, path, body=body, cookies=cookies or self.cookies, epoch=epoch)

    def expire_step_up(self) -> None:
        self.run_sql("UPDATE prks.sessions SET stepped_up_at = now() - interval '6 minutes'")

    def step_up(self, cookies: Optional[dict[str, str]] = None) -> Any:
        options = self.send("POST", STEP_UP + "/options", cookies=cookies)
        self.assertEqual(options.status, 200, options.raw)
        passkey = options.body["passkey"]
        credential = self.authenticator_for([e["id"] for e in passkey["allowCredentials"]]).get(
            passkey, origin=self.origin)
        return self.send("POST", STEP_UP, {"credential": credential}, cookies=cookies)

    def events(self) -> list[tuple[str, str, Optional[str]]]:
        lines = [json.loads(line) for line in self.logs.getvalue().splitlines() if line.startswith("{")]
        return [(e["event"], e["outcome"], e.get("reason")) for e in lines]

    def members_state(self) -> list[dict[str, Any]]:
        return self.run_sql("SELECT user_id, role FROM prks.library_memberships ORDER BY user_id")

    def test_the_routes_that_need_a_step_up_refuse_without_one_and_run_after_it(self) -> None:
        member = self.user("Member", library=self.lib, role="editor")
        self.expire_step_up()
        before = (self.members_state(), self.run_sql("SELECT count(*) AS n FROM prks.users")[0]["n"])
        cases = (
            ("GET", "/api/backups/download?token=" + "0" * 32, None),
            ("POST", "/api/backups/restore", {"token": "x", "confirm": "RESTORE"}),
            ("POST", "/api/backups/bring-back", {"token": "x", "entries": [{"kind": "work", "id": "x"}]}),
            ("POST", MEMBERS, {"login": "Alice", "role": "reader"}),
            ("PATCH", f"{MEMBERS}/{member}", {"role": "reader"}),
            ("DELETE", f"{MEMBERS}/{member}", None),
            ("POST", f"{MEMBERS}/{member}/setup-code", None),
            ("POST", f"{MEMBERS}/{member}/disable", None),
            ("POST", f"{MEMBERS}/{member}/enable", None),
        )
        for method, path, body in cases:
            with self.subTest(method=method, path=path):
                res = self.send(method, path, body)
                self.assertEqual((res.status, res.body.get("error")), (403, "step_up_required"), res.raw)
        self.assertEqual((self.members_state(), self.run_sql("SELECT count(*) AS n FROM prks.users")[0]["n"]),
                         before)
        self.assertIn(("access.refused", "refused", "step_up_required"), self.events())
        with self.subTest(case="reads need none"):
            self.assertEqual(self.send("GET", MEMBERS).status, 200)
        stepped = self.step_up()
        self.assertEqual((stepped.status, stepped.body), (200, {"step_up_seconds_left": 300}))
        self.assertEqual(self.send("GET", "/api/backups/download?token=" + "0" * 32).status, 404)
        self.assertEqual(self.send("PATCH", f"{MEMBERS}/{member}", {"role": "reader"}).status, 200)

    def staged_archive(self) -> tuple[str, str]:
        """A backup of this Library staged for the owner: ``(token, staged path)``."""
        root = self._storage.root
        out = tempfile.mkdtemp(prefix="prks-pg-backup-")
        self.addCleanup(shutil.rmtree, out, True)
        storage = object_jobs.root_storage(root)
        assert storage is not None
        archive = backup.write_backup(self.db.config.conninfo, storage, self.lib, out,
                                      prks_version="0.8.0-test", originator=None).path
        token = uuid.uuid4().hex
        path = staged.staged_path(root, token, self.owner)
        shutil.copyfile(archive, path)
        return token, path

    def test_a_step_up_that_runs_out_before_the_restore_starts_refuses_it_and_keeps_the_upload(self) -> None:
        token, path = self.staged_archive()
        upload = os.stat(path).st_ino
        held = backup_jobs.held_staged

        @contextmanager
        def slow(archive: str, root: str) -> Iterator[str]:
            with held(archive, root) as target:
                # The restore reads the upload itself, moved: no copy that a retry must make again.
                self.assertEqual((os.stat(target).st_ino, os.path.exists(path)), (upload, False))
                self.assertEqual(backup_jobs.prune_restore_copies(root), 0)
                with self.assertRaises(backup_jobs.CopyFailed), held(archive, root):
                    pass
                self.expire_step_up()
                yield target

        synced: list[tuple[tuple[str, ...], bool]] = []
        sync = backup_jobs.fsync_directories

        def recorded(*paths: str) -> bool:
            synced.append((paths, os.path.exists(path)))
            return sync(*paths)

        epoch = self.library_epoch()
        with mock.patch.object(backup_jobs, "held_staged", slow), \
                mock.patch.object(backup_jobs, "fsync_directories", side_effect=recorded):
            res = self.send("POST", "/api/backups/restore", {"token": token, "confirm": "RESTORE"})
        self.assertEqual((res.status, res.body.get("error")), (403, "step_up_required"), res.raw)
        directories = (os.path.dirname(path), backup_jobs.restore_dir(self._storage.root))
        self.assertEqual(synced, [(directories, False), (directories, True)])
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.restore_runs")[0]["n"], 0)
        self.assertEqual(self.library_epoch(), epoch)
        self.assertIn(("access.refused", "refused", "step_up_required"), self.events())
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(os.listdir(backup_jobs.restore_dir(self._storage.root)), [])
        self.assertEqual(self.step_up().status, 200)
        restored = self.send("POST", "/api/backups/restore", {"token": token, "confirm": "RESTORE"})
        self.assertEqual((restored.status, restored.body.get("status")), (200, "restored"), restored.raw)
        self.assertEqual(restored.body["epoch"], epoch + 1)
        self.assertFalse(os.path.exists(path))

    def new_folder(self, title: str) -> str:
        res = self.send("POST", "/api/folders", {"title": title})
        self.assertEqual(res.status, 200, res.raw)
        return str(res.body["id"])

    def test_a_step_up_that_runs_out_before_entries_come_back_adds_none_and_keeps_the_upload(self) -> None:
        folder = self.new_folder("Kept in the backup")
        token, path = self.staged_archive()
        self.run_sql("DELETE FROM prks.folders WHERE id = %s RETURNING id", (folder,))
        chosen = {"token": token, "entries": [{"kind": "folder", "id": folder}]}
        held = backup_jobs.held_staged

        @contextmanager
        def slow(archive: str, root: str) -> Iterator[str]:
            with held(archive, root) as target:
                self.expire_step_up()
                yield target

        with mock.patch.object(backup_jobs, "held_staged", slow):
            res = self.send("POST", "/api/backups/bring-back", chosen)
        self.assertEqual((res.status, res.body.get("error")), (403, "step_up_required"), res.raw)
        self.assertEqual(self.run_sql("SELECT id FROM prks.folders"), [])
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(self.step_up().status, 200)
        self.assertEqual(self.send("POST", "/api/backups/bring-back", chosen).body, {"added": {"folder": 1}})

    def test_missing_entries_are_listed_and_brought_back_once_and_the_upload_stays(self) -> None:
        folder = self.new_folder("Kept in the backup")
        kept = self.new_folder("Never deleted")
        token, path = self.staged_archive()
        self.run_sql("DELETE FROM prks.folders WHERE id = %s RETURNING id", (folder,))
        epoch = self.library_epoch()

        def states() -> dict[str, str]:
            res = self.send("POST", "/api/backups/contents", {"token": token})
            self.assertEqual(res.status, 200, res.raw)
            return {entry["id"]: entry["state"] for entry in res.body["entries"]}

        self.assertEqual(states(), {folder: "missing", kept: "same"})
        self.assertEqual([row["id"] for row in self.run_sql("SELECT id FROM prks.folders")], [kept])
        chosen = {"token": token, "entries": [{"kind": "folder", "id": folder}]}
        res = self.send("POST", "/api/backups/bring-back", chosen)
        self.assertEqual((res.status, res.body), (200, {"added": {"folder": 1}}), res.raw)
        self.assertEqual(states(), {folder: "same", kept: "same"})
        again = self.send("POST", "/api/backups/bring-back", chosen)
        self.assertEqual((again.status, again.body["reason"]), (409, "library_changed"), again.raw)
        self.assertEqual(self.library_epoch(), epoch)
        self.assertTrue(os.path.isfile(path))
        self.assertIn(("backup.bring_back", "success", None), self.events())
        self.assertIn(("backup.bring_back", "failure", "library_changed"), self.events())

    def test_the_contents_of_a_backup_need_the_owner_who_uploaded_it(self) -> None:
        token, _path = self.staged_archive()
        body = {"token": token, "entries": [{"kind": "work", "id": "x"}]}
        for wrong in ({"token": "0" * 32}, {"token": "../" + token}):
            for path in ("contents", "bring-back"):
                with self.subTest(path=path, wrong=wrong):
                    res = self.send("POST", f"/api/backups/{path}", {**body, **wrong})
                    self.assertEqual((res.status, res.body["reason"]), (400, "unknown_token"), res.raw)
        for entries in ([], [{"kind": "tag", "id": "x"}], [{"kind": "work"}], "x"):
            with self.subTest(entries=entries):
                self.assertEqual(self.send("POST", "/api/backups/bring-back",
                                           {"token": token, "entries": entries}).status, 400)
        self.run_sql("UPDATE prks.library_memberships SET role = 'editor' WHERE user_id = %s RETURNING user_id",
                     (self.owner,))
        for path in ("contents", "bring-back"):
            with self.subTest(path=path, role="editor"):
                self.assertEqual(self.send("POST", f"/api/backups/{path}", body).status, 403)

    def test_a_restore_directory_that_cannot_be_made_answers_507_and_keeps_the_upload(self) -> None:
        token, path = self.staged_archive()
        epoch = self.library_epoch()
        with mock.patch.object(backup_jobs, "restore_dir", side_effect=OSError(errno.ENOSPC, "full")):
            res = self.send("POST", "/api/backups/restore", {"token": token, "confirm": "RESTORE"})
        self.assertEqual(res.status, 507, res.raw)
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(self.library_epoch(), epoch)
        with backup_jobs.held_staged(path, self._storage.root):
            pass
        self.assertTrue(os.path.isfile(path))

    def test_a_refused_restore_whose_upload_cannot_go_back_says_the_upload_is_lost(self) -> None:
        token, path = self.staged_archive()
        epoch = self.library_epoch()
        restore_dir = backup_jobs.restore_dir(self._storage.root)
        rename = os.rename

        def no_way_back(src: str, dst: str) -> None:
            if os.path.dirname(src) == restore_dir:
                raise OSError(errno.ENOSPC, "full")
            rename(src, dst)

        held = backup_jobs.held_staged

        @contextmanager
        def expiring(archive: str, root: str) -> Iterator[str]:
            with held(archive, root) as target:
                self.expire_step_up()
                yield target

        with mock.patch.object(backup_jobs, "held_staged", expiring), \
                mock.patch.object(backup_jobs.os, "rename", side_effect=no_way_back):
            res = self.send("POST", "/api/backups/restore", {"token": token, "confirm": "RESTORE"})
        self.assertEqual((res.status, res.body.get("reason")), (507, "staged_lost"), res.raw)
        self.assertIn(("access.refused", "refused", "step_up_required"), self.events())
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.restore_runs")[0]["n"], 0)
        self.assertEqual(self.library_epoch(), epoch)
        self.assertFalse(os.path.exists(path))
        self.assertEqual(backup_jobs.prune_restore_copies(self._storage.root), 1)
        self.assertEqual(self.step_up().status, 200)
        again = self.send("POST", "/api/backups/restore", {"token": token, "confirm": "RESTORE"})
        self.assertEqual((again.status, again.body.get("reason")), (400, "unknown_token"), again.raw)

    def test_a_member_without_the_capability_is_refused_before_the_step_up(self) -> None:
        self.user("Editor", library=self.lib, role="editor")
        editor = self.session_cookie("Editor")
        self.expire_step_up()
        res = self.send("POST", MEMBERS, {"login": "Alice", "role": "reader"}, cookies=editor)
        self.assertEqual((res.status, res.body.get("error")), (403, "forbidden"))

    def test_the_holder_manages_passkeys_and_recovery_codes(self) -> None:
        listed = self.send("GET", PASSKEYS)
        self.assertEqual(listed.status, 200)
        self.assertEqual(listed.header("Cache-Control"), ["no-store"])
        self.assertEqual(len(listed.body["passkeys"]), 1)
        self.assertEqual(listed.body["recovery_codes_left"], 0)
        self.assertTrue(0 < listed.body["step_up_seconds_left"] <= 300)
        first_id = listed.body["passkeys"][0]["id"]

        for bad in ({"name": "Tab\there"}, {"name": "x" * 101}, {"name": 7}):
            with self.subTest(name=bad):
                refused = self.send("POST", PASSKEYS + "/options", bad)
                self.assertEqual((refused.status, refused.body), (400, {"error": "invalid_name"}))
                self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.session_ceremonies")[0]["n"], 0)
        options = self.send("POST", PASSKEYS + "/options", {"name": "Phone"})
        self.assertEqual(options.status, 200, options.raw)
        authenticator = SoftwareAuthenticator(self.origin)
        credential = authenticator.create(options.body["passkey"])
        added = self.send("POST", PASSKEYS, {"credential": credential, "name": "Phone"})
        self.assertEqual((added.status, added.body["name"]), (201, "Phone"), added.raw)
        self.authenticators[b64url(authenticator.credential_id)] = authenticator
        repeat = self.send("POST", PASSKEYS, {"credential": credential, "name": "Phone"})
        self.assertEqual((repeat.status, repeat.body), (409, {"error": "ceremony_expired"}))

        renamed = self.send("PATCH", f"{PASSKEYS}/{added.body['id']}", {"name": "Work phone"})
        self.assertEqual((renamed.status, renamed.body["name"]), (200, "Work phone"))
        self.assertEqual(self.send("PATCH", f"{PASSKEYS}/{added.body['id']}", {"name": ""}).body,
                         {"error": "invalid_name"})

        for bad in ({}, {"replaces": "not-a-set"}, {"replaces": 7}):
            with self.subTest(body=bad):
                refused = self.send("POST", "/api/account/recovery-codes", bad)
                self.assertEqual((refused.status, refused.body), (400, {"error": "invalid_request"}))
        self.assertIsNone(self.send("GET", PASSKEYS).body["recovery_codes_set"])
        codes = self.send("POST", "/api/account/recovery-codes", {"replaces": None})
        self.assertEqual((codes.status, len(codes.body["recovery_codes"])), (200, 10))
        self.assertEqual(codes.header("Cache-Control"), ["no-store"])
        made_set = self.send("GET", PASSKEYS).body["recovery_codes_set"]
        self.assertIsInstance(made_set, str)
        self.assertEqual(codes.body["recovery_codes_set"], made_set)
        logins = self.run_sql("SELECT login_name FROM prks.users")
        self.assertEqual([codes.body["login"]], [row["login_name"] for row in logins])
        repeat = self.send("POST", "/api/account/recovery-codes", {"replaces": None})
        self.assertEqual((repeat.status, repeat.body), (409, {"error": "recovery_codes_changed"}))
        self.assertEqual(self.send("GET", PASSKEYS).body["recovery_codes_set"], made_set)

        removed = self.send("DELETE", f"{PASSKEYS}/{first_id}")
        self.assertEqual((removed.status, removed.body), (200, {"removed": True}))
        last = self.send("DELETE", f"{PASSKEYS}/{added.body['id']}")
        self.assertEqual((last.status, last.body), (409, {"error": "last_passkey"}))
        for bad in ("not-a-uuid", first_id):
            self.assertEqual(self.send("DELETE", f"{PASSKEYS}/{bad}").body, {"error": "not_found"})
        listed = self.send("GET", PASSKEYS).body
        self.assertEqual(([key["name"] for key in listed["passkeys"]], listed["recovery_codes_left"]),
                         (["Work phone"], 10))
        events = self.events()
        for event in (("auth.passkey_add", "success", None), ("auth.passkey_remove", "refused", "last_passkey"),
                      ("auth.recovery_codes", "success", None),
                      ("auth.recovery_codes", "refused", "recovery_codes_changed")):
            self.assertIn(event, events)
        for code in codes.body["recovery_codes"]:
            self.assertNotIn(code, self.logs.getvalue())

    def test_changes_need_a_step_up_and_a_rename_does_not(self) -> None:
        self.expire_step_up()
        (holder,) = self.run_sql("SELECT DISTINCT user_id, library_id FROM prks.sessions")
        passkey_id = self.send("GET", PASSKEYS).body["passkeys"][0]["id"]
        for method, path, body, event in (
                ("POST", PASSKEYS + "/options", {"name": None}, "access.refused"),
                ("POST", "/api/account/recovery-codes", {"replaces": None}, "auth.recovery_codes"),
                ("DELETE", f"{PASSKEYS}/{passkey_id}", None, "auth.passkey_remove")):
            with self.subTest(method=method, path=path):
                # The security logger stops propagating once a setup attaches its file.
                with self.assertLogs("prks.security", level="INFO") as captured:
                    res = self.send(method, path, body)
                self.assertEqual((res.status, res.body), (403, {"error": "step_up_required"}))
                lines = [json.loads(record.getMessage()) for record in captured.records]
                self.assertEqual([(e["event"], e["outcome"], e.get("reason"), e.get("actor"), e.get("library"))
                                  for e in lines],
                                 [("access.granted", "success", "read_library", str(holder["user_id"]),
                                   str(holder["library_id"])),
                                  (event, "refused", "step_up_required", str(holder["user_id"]), str(holder["library_id"]))])
        self.assertEqual(self.send("PATCH", f"{PASSKEYS}/{passkey_id}", {"name": "Laptop"}).status, 200)
        encoded = "".join(f"%{ord(c):02X}" for c in passkey_id)
        self.assertEqual(self.send("PATCH", f"{PASSKEYS}/{encoded}", {"name": "Desk"}).body["name"], "Desk")
        twice = encoded.replace("%", "%25")
        self.assertEqual(self.send("PATCH", f"{PASSKEYS}/{twice}", {"name": "Desk"}).status, 404)

    def test_a_refused_step_up_answer_says_so(self) -> None:
        self.expire_step_up()
        options = self.send("POST", STEP_UP + "/options").body["passkey"]
        credential = self.authenticator_for([e["id"] for e in options["allowCredentials"]]).get(
            options, origin="https://evil.example")
        refused = self.send("POST", STEP_UP, {"credential": credential})
        self.assertEqual((refused.status, refused.body), (403, {"error": "passkey_refused"}))
        self.assertEqual(self.send("GET", PASSKEYS).body["step_up_seconds_left"], 0)
        again = self.send("POST", STEP_UP, {"credential": credential})
        self.assertEqual((again.status, again.body), (409, {"error": "ceremony_expired"}))
        self.assertIn(("auth.step_up", "failure", "passkey_refused"), self.events())

    def test_methods_sign_in_and_origin_are_checked(self) -> None:
        for method, path, allowed in (("PUT", PASSKEYS, "GET, POST"), ("GET", STEP_UP, "POST"),
                                      ("GET", PASSKEYS + "/options", "POST"),
                                      ("POST", f"{PASSKEYS}/x", "PATCH, DELETE")):
            with self.subTest(method=method, path=path):
                res = self.send(method, path, {} if method != "GET" else None)
                self.assertEqual((res.status, res.header("Allow")), (405, [allowed]))
        self.assertEqual(self.call("GET", PASSKEYS).status, 401)
        cross = self.call("POST", STEP_UP + "/options", cookies=self.cookies, origin="https://evil.example")
        self.assertEqual((cross.status, cross.body), (403, {"error": "origin_not_allowed"}))

    def test_the_sign_in_answer_shows_the_notices_and_the_reader_dismisses_them(self) -> None:
        self.assertEqual(self.send("GET", NOTICES).body, {"notices": []})
        refused = self.sign_in_password(password="not the passphrase")
        self.assertEqual(refused.status, 401)
        signed_in = self.sign_in()
        self.assertEqual(signed_in.status, 200, signed_in.raw)
        notices = signed_in.body["notices"]
        self.assertEqual([(n["kind"], n["count"]) for n in notices["notices"]], [("sign_in_failed", 1)])
        self.assertTrue(notices["notices"][0]["last_at"].endswith("+00:00"))
        cookies = {"prks_session": signed_in.cookies["prks_session"]["value"]}
        listed = self.send("GET", NOTICES, cookies=cookies).body
        # The sign-in from a new browser of this used account is a notice too, written after the answer read.
        self.assertEqual({n["kind"] for n in listed["notices"]}, {"sign_in_failed", "new_device"})
        shown = [n["version"] for n in notices["notices"]]
        dismissed = self.send("POST", NOTICES + "/dismiss", {"versions": shown}, cookies=cookies)
        self.assertEqual((dismissed.status, dismissed.body), (200, {"dismissed": 1}))
        self.assertEqual([n["kind"] for n in self.send("GET", NOTICES, cookies=cookies).body["notices"]],
                         ["new_device"])

    def test_a_dismissal_needs_a_short_list_of_versions(self) -> None:
        for body in ({}, {"versions": 1}, {"versions": ["1"]}, {"versions": [True]}, {"versions": [1.5]},
                     {"versions": [0]}, {"versions": [2 ** 53]}, {"versions": list(range(1, 11))}, []):
            with self.subTest(body=body):
                res = self.send("POST", NOTICES + "/dismiss", body)
                self.assertEqual((res.status, res.body), (400, {"error": "invalid_request"}))
        self.assertEqual(self.call("GET", NOTICES).status, 401)
        self.assertEqual(self.send("PUT", NOTICES, {}).header("Allow"), ["GET"])
        self.assertEqual(self.send("POST", NOTICES + "/dismiss", {"versions": []}).body, {"dismissed": 0})
        cross = self.call("POST", NOTICES + "/dismiss", body={"versions": [1]}, cookies=self.cookies,
                          origin="https://evil.example")
        self.assertEqual((cross.status, cross.body), (403, {"error": "origin_not_allowed"}))


class LoopbackAccountFactorsTests(HttpAuthTestCase):
    def test_loopback_owner_mode_has_no_passkeys_and_no_step_up(self) -> None:
        self.serve(self.settings(AuthMode.LOOPBACK_OWNER))
        self.assertEqual(self.call("GET", PASSKEYS).status, 404)
        self.assertEqual(self.call("POST", STEP_UP + "/options").status, 404)
        self.assertEqual(self.call("GET", NOTICES).status, 404)
        res = self.call("GET", "/api/backups/download?token=" + "0" * 32)
        self.assertEqual(res.status, 404)
        self.assertEqual(res.body.get("reason"), "unknown_token")
