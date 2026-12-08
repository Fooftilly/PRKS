"""The keyed request contract over HTTP (#822): replay, reuse, close, late commit, restart.

``POST /api/works`` is the keyed route these cases drive; the import and the
merges run the same ``request_outcomes.keyed`` and have their own cases.
"""

from __future__ import annotations

import threading
import time
import uuid
from typing import Any, Callable
from unittest import mock

from tests.pg.server_api_fixtures import ServerApiTestCase

_KEY = "PRKS-Request-Key"
OWN_ADVISORY_LOCKS = ("SELECT 1 FROM pg_locks WHERE locktype = 'advisory'"
                      " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")


class RequestOutcomeTests(ServerApiTestCase):
    def create(self, key: str, title: str = "Keyed", **fields: Any) -> Any:
        return self.send("POST", "/api/works", {"title": title, **fields}, headers=[(_KEY, key)])

    def close(self, key: str) -> Any:
        return self.send("POST", f"/api/request-outcomes/{key}/close")

    def works(self) -> list[str]:
        return [row["title"] for row in self.sql("SELECT title FROM prks.works ORDER BY title")]

    def wait_for_key_waiter(self) -> None:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.sql("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
                        " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())"):
                return
            time.sleep(0.02)
        self.fail("nothing waited for the request key")

    def paused_create(self, key: str, second: Callable[[], Any]) -> tuple[Any, Any]:
        """Run a keyed create, then ``second`` while the create holds its key; both answers."""
        from backend.domain.works import commands

        entered, release = threading.Event(), threading.Event()
        create_work = commands.create_work

        def held(*args: Any, **kwargs: Any) -> Any:
            created = create_work(*args, **kwargs)
            if not entered.is_set():
                entered.set()
                release.wait(30)
            return created

        answers: dict[str, Any] = {}
        with mock.patch.object(commands, "create_work", held):
            first = threading.Thread(target=lambda: answers.__setitem__("first", self.create(key)))
            first.start()
            self.assertTrue(entered.wait(30))
            other = threading.Thread(target=lambda: answers.__setitem__("second", second()))
            other.start()
            try:
                self.wait_for_key_waiter()
            finally:
                release.set()
                first.join(60)
                other.join(60)
        return answers["first"], answers["second"]

    def stale(self, method: str, path: str, epoch: int, key: str = "", body: Any = None) -> Any:
        headers = [(_KEY, key)] if key else None
        return self.call(method, path, body=body, cookies=self.cookies, epoch=epoch, headers=headers)

    def assert_refused(self, res: Any, status: int, code: str) -> None:
        self.assertEqual(self.refused(res, status)["error"], code)

    def test_a_recorded_outcome_answers_during_maintenance(self) -> None:
        key = str(uuid.uuid4())
        work_id = self.ok(self.create(key))["id"]
        self.sql("UPDATE prks.libraries SET maintenance = 'restore', maintenance_run = gen_random_uuid()")
        self.assertEqual(self.ok(self.create(key))["id"], work_id)
        self.assertEqual(self.ok(self.close(key))["outcome"], "committed")
        unused = str(uuid.uuid4())
        self.assert_refused(self.create(unused, "During"), 503, "MAINTENANCE")
        self.assert_refused(self.close(unused), 503, "MAINTENANCE")
        self.sql("UPDATE prks.libraries SET maintenance = NULL, maintenance_run = NULL")
        self.assertEqual(self.works(), ["Keyed"])
        self.assertEqual(self.ok(self.close(unused))["outcome"], "closed")

    def test_a_recorded_outcome_survives_an_epoch_change_and_an_unused_key_is_fenced(self) -> None:
        key = str(uuid.uuid4())
        acted_on = self.library_epoch()
        work_id = self.ok(self.create(key))["id"]
        self.sql("UPDATE prks.libraries SET epoch = epoch + 1")  # a restore that kept the outcome row
        replay = self.stale("POST", "/api/works", acted_on, key, {"title": "Keyed"})
        self.assertEqual(self.ok(replay)["id"], work_id)
        self.assertEqual(replay.header("PRKS-Library-Epoch"), [str(acted_on + 1)])
        closed = self.stale("POST", f"/api/request-outcomes/{key}/close", acted_on)
        self.assertEqual(self.ok(closed)["outcome"], "committed")
        self.assertEqual(closed.header("PRKS-Library-Epoch"), [str(acted_on + 1)])
        unused = str(uuid.uuid4())
        self.assert_refused(self.stale("POST", "/api/works", acted_on, unused, {"title": "Old"}),
                            409, "LIBRARY_EPOCH_CHANGED")
        self.assert_refused(self.stale("POST", f"/api/request-outcomes/{unused}/close", acted_on),
                            409, "LIBRARY_EPOCH_CHANGED")
        self.assertEqual(self.works(), ["Keyed"])
        self.assertEqual(self.ok(self.close(unused))["outcome"], "closed")

    def test_the_key_lock_leaves_a_pool_of_one_to_the_request(self) -> None:
        db = self.open_db(pool_max=1)
        with db.session_lock("prks.request_key:test"):
            self.assertEqual(db.query(lambda tx: tx.execute("SELECT 1 AS one").fetchone()), {"one": 1})
            held = self.sql("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted"
                            " AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())")
            self.assertTrue(held)
        deadline = time.monotonic() + 10
        while self.sql(OWN_ADVISORY_LOCKS) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(self.sql(OWN_ADVISORY_LOCKS), [])

    def test_a_close_waits_for_the_key_before_it_takes_a_pool_of_one(self) -> None:
        from backend.domain import request_outcomes
        from backend.domain.identity.authorization import Capability
        from backend.domain.identity.library_scope import library_command

        db = self.open_db(pool_max=1)
        key = str(uuid.uuid4())
        request = request_outcomes.RequestKey(key, "POST /api/works", "0" * 64)
        holding, release = threading.Event(), threading.Event()
        answers: dict[str, Any] = {}
        with self.acting() as ctx:
            def run_request() -> None:
                with request_outcomes.held(db, ctx, key):
                    holding.set()
                    release.wait(30)
                    answers["request"] = library_command(db, ctx, Capability.EDIT_LIBRARY, lambda scope: (
                        request_outcomes.keyed(scope, ctx, request, lambda _s: {"id": "W-1"})))

            first = threading.Thread(target=run_request)
            first.start()
            self.assertTrue(holding.wait(30))
            closing = threading.Thread(target=lambda: answers.__setitem__(
                "close", request_outcomes.close_request(db, ctx, key)[0]))
            closing.start()
            try:
                self.wait_for_key_waiter()
            finally:
                release.set()
                first.join(60)
                closing.join(60)
        self.assertEqual(answers["request"], {"id": "W-1"})
        self.assertEqual(answers["close"], {"request_key": key, "outcome": "committed", "route": "POST /api/works",
                                            "response": {"id": "W-1"}})

    def test_an_overlapping_duplicate_create_waits_and_creates_once(self) -> None:
        key = str(uuid.uuid4())
        first, second = self.paused_create(key, lambda: self.create(key))
        self.assertEqual(self.ok(second), self.ok(first))
        self.assertEqual(self.works(), ["Keyed"])

    def test_a_close_during_a_create_waits_and_answers_it(self) -> None:
        key = str(uuid.uuid4())
        first, closed = self.paused_create(key, lambda: self.close(key))
        self.assertEqual(self.ok(closed), {"request_key": key, "outcome": "committed",
                                           "route": "POST /api/works", "response": self.ok(first)})

    def test_a_lost_answer_is_answered_again_and_creates_once(self) -> None:
        key = str(uuid.uuid4())
        first = self.ok(self.create(key))
        self.assertEqual(self.ok(self.create(key)), first)
        self.assertEqual(self.works(), ["Keyed"])

    def test_a_replay_survives_a_server_restart(self) -> None:
        key = str(uuid.uuid4())
        first = self.ok(self.create(key))
        self.httpd.shutdown()
        self.httpd.server_close()
        self.serve()
        self.cookies = self.session_cookie()
        self.assertEqual(self.ok(self.create(key)), first)
        self.assertEqual(self.works(), ["Keyed"])

    def test_a_key_sent_with_another_body_is_refused(self) -> None:
        key = str(uuid.uuid4())
        self.ok(self.create(key))
        self.assertEqual(self.refused(self.create(key, "Other"), 409)["code"], "REQUEST_KEY_REUSED")
        self.assertEqual(self.works(), ["Keyed"])

    def test_another_users_key_is_refused_and_never_revealed(self) -> None:
        key = str(uuid.uuid4())
        self.ok(self.create(key))
        self.user("Editor", library=self.lib, role="editor")
        editor = self.session_cookie("Editor")
        for method, path, body in (("POST", "/api/works", {"title": "Keyed"}),
                                   ("POST", f"/api/request-outcomes/{key}/close", None)):
            with self.subTest(path=path):
                res = self.call(method, path, body=body, cookies=editor, epoch=self.library_epoch(),
                                headers=[(_KEY, key)])
                self.assertEqual(self.refused(res, 409)["code"], "REQUEST_KEY_REUSED")
        self.assertEqual(self.works(), ["Keyed"])

    def test_another_users_closed_key_is_refused_as_reused(self) -> None:
        key = str(uuid.uuid4())
        self.ok(self.close(key))
        self.user("Editor", library=self.lib, role="editor")
        res = self.call("POST", "/api/works", body={"title": "Keyed"}, cookies=self.session_cookie("Editor"),
                        epoch=self.library_epoch(), headers=[(_KEY, key)])
        self.assertEqual(self.refused(res, 409)["code"], "REQUEST_KEY_REUSED")

    def test_a_close_answers_the_committed_request(self) -> None:
        key = str(uuid.uuid4())
        created = self.ok(self.create(key))
        expected = {"request_key": key, "outcome": "committed", "route": "POST /api/works", "response": created}
        self.assertEqual(self.ok(self.close(key)), expected)
        self.assertEqual(self.ok(self.close(key)), expected)

    def test_a_request_that_arrives_after_its_close_changes_nothing(self) -> None:
        key = str(uuid.uuid4())
        self.assertEqual(self.ok(self.close(key)), {"request_key": key, "outcome": "closed"})
        self.assertEqual(self.refused(self.create(key), 409)["code"], "REQUEST_CLOSED")
        self.assertEqual(self.works(), [])
        self.assertEqual(self.ok(self.close(key)), {"request_key": key, "outcome": "closed"})

    def test_a_failed_request_leaves_its_key_unused(self) -> None:
        key = str(uuid.uuid4())
        res = self.create(key, roles=[{"person_id": "P-" + "0" * 32, "role_type": "Author"}])
        self.assertEqual(self.refused(res, 409)["code"], "PERSON_NOT_FOUND")
        first = self.ok(self.create(key))
        self.assertEqual(self.ok(self.create(key)), first)
        self.assertEqual(self.works(), ["Keyed"])

    def test_a_replay_does_not_link_the_playlist_again(self) -> None:
        playlist = self.ok(self.send("POST", "/api/playlists", {"name": "Reading"}))["id"]
        key = str(uuid.uuid4())
        work = self.ok(self.create(key, playlist_id=playlist))["id"]
        self.ok(self.send("DELETE", f"/api/playlists/{playlist}/items/{work}"))
        self.ok(self.create(key, playlist_id=playlist))
        self.assertEqual(self.sql("SELECT work_id FROM prks.playlist_items WHERE playlist_id = %s", (playlist,)), [])

    def test_the_playlist_link_commits_with_the_create(self) -> None:
        from backend.domain.organization import playlists

        playlist = self.ok(self.send("POST", "/api/playlists", {"name": "Reading"}))["id"]
        key = str(uuid.uuid4())
        with mock.patch.object(playlists, "set_work_playlist", side_effect=RuntimeError("link failed")):
            self.assertEqual(self.create(key, playlist_id=playlist).status, 500)
        self.assertEqual(self.works(), [])
        work = self.ok(self.create(key, playlist_id=playlist))["id"]
        self.assertEqual(self.sql("SELECT work_id FROM prks.playlist_items WHERE playlist_id = %s", (playlist,)),
                         [{"work_id": work}])

    def test_a_create_into_a_deleted_playlist_files_the_work_in_none(self) -> None:
        playlist = self.ok(self.send("POST", "/api/playlists", {"name": "Reading"}))["id"]
        self.ok(self.send("DELETE", f"/api/playlists/{playlist}"))
        self.ok(self.create(str(uuid.uuid4()), playlist_id=playlist))
        self.assertEqual(self.works(), ["Keyed"])
        self.assertEqual(self.sql("SELECT work_id FROM prks.playlist_items"), [])

    def test_a_replay_answers_after_its_folder_is_gone(self) -> None:
        folder = self.ok(self.send("POST", "/api/folders", {"name": "Inbox"}))["id"]
        key = str(uuid.uuid4())
        work = self.ok(self.create(key, folder_id=folder))["id"]
        self.ok(self.send("DELETE", f"/api/works/{work}"))
        self.ok(self.send("DELETE", f"/api/folders/{folder}"))
        self.assertEqual(self.ok(self.create(key, folder_id=folder)), {"id": work})
