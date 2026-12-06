"""The keyed request contract over HTTP (#822): replay, reuse, close, late commit, restart.

``POST /api/works`` is the keyed route these cases drive; the import and the
merges run the same ``request_outcomes.keyed`` and have their own cases.
"""

from __future__ import annotations

import os
import uuid
from typing import Any

from tests.pg.server_api_fixtures import ServerApiTestCase

_KEY = "PRKS-Request-Key"


class RequestOutcomeTests(ServerApiTestCase):
    def create(self, key: str, title: str = "Keyed", **fields: Any) -> Any:
        return self.send("POST", "/api/works", {"title": title, **fields}, headers=[(_KEY, key)])

    def close(self, key: str) -> Any:
        return self.send("POST", f"/api/request-outcomes/{key}/close")

    def works(self) -> list[str]:
        return [row["title"] for row in self.sql("SELECT title FROM prks.works ORDER BY title")]

    def stored_files(self) -> int:
        assert self.storage is not None
        return sum(len(files) for _dir, _dirs, files in os.walk(self.storage.pdfs_dir))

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

    def test_a_replayed_upload_stores_no_file(self) -> None:
        key = str(uuid.uuid4())
        upload = self.upload_fields("keyed upload", "paper.pdf")
        first = self.ok(self.create(key, **upload))
        stored = self.stored_files()
        self.assertGreater(stored, 0)
        self.assertEqual(self.ok(self.create(key, **upload)), first)
        self.assertEqual(self.stored_files(), stored)

    def test_a_closed_upload_stores_no_file(self) -> None:
        key = str(uuid.uuid4())
        self.ok(self.close(key))
        before = self.stored_files()
        res = self.create(key, **self.upload_fields("closed upload", "paper.pdf"))
        self.assertEqual(self.refused(res, 409)["code"], "REQUEST_CLOSED")
        self.assertEqual(self.stored_files(), before)

    def test_a_replay_answers_after_its_folder_is_gone(self) -> None:
        folder = self.ok(self.send("POST", "/api/folders", {"name": "Inbox"}))["id"]
        key = str(uuid.uuid4())
        work = self.ok(self.create(key, folder_id=folder))["id"]
        self.ok(self.send("DELETE", f"/api/works/{work}"))
        self.ok(self.send("DELETE", f"/api/folders/{folder}"))
        self.assertEqual(self.ok(self.create(key, folder_id=folder)), {"id": work})
