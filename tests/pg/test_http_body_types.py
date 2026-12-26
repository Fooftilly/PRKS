"""A body field of the wrong JSON type is a 400 that stores nothing, on every catalogue write route.

Each route's contract model decides the types, so a REST write refuses what
the family's sync operation refuses.
"""

from __future__ import annotations

from typing import Any

from backend.domain.people.person_metadata_rules import SYNCED_FIELDS
from tests.pg.server_api_fixtures import ServerApiTestCase

WRONG: tuple[Any, ...] = (5, True, False, ["a"], {"x": 1})


class BodyTypeTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()

        def new(path: str, body: dict[str, Any]) -> str:
            return str(self.ok(self.send("POST", path, body))["id"])

        self.group = new("/api/person-groups", {"name": "Group", "description": "About"})
        self.playlist = new("/api/playlists", {"title": "Playlist", "description": "About"})
        self.folder = new("/api/folders", {"title": "Folder", "description": "About"})
        self.person = new("/api/persons", {"first_name": "Ada", "last_name": "Example"})
        self.tag = new("/api/tags", {"name": "tag", "color": "#123abc"})
        self.work = new("/api/works", {"title": "Work"})

    def stored(self) -> dict[str, Any]:
        """Every catalogue the routes write, as the API answers it."""
        return {path: self.ok(self.get(path)) for path in (
            "/api/person-groups", f"/api/person-groups/{self.group}", "/api/playlists",
            f"/api/playlists/{self.playlist}", "/api/folders", f"/api/folders/{self.folder}",
            "/api/persons", f"/api/persons/{self.person}", "/api/tags", f"/api/works/{self.work}/tag-options",
            f"/api/folders/{self.folder}/tag-options")}

    def test_a_field_of_the_wrong_type_is_refused_and_nothing_changes(self) -> None:
        group, playlist, folder = (f"/api/person-groups/{self.group}", f"/api/playlists/{self.playlist}",
                                   f"/api/folders/{self.folder}")
        person, tag = f"/api/persons/{self.person}", f"/api/tags/{self.tag}"
        cases: tuple[tuple[str, str, dict[str, Any], tuple[str, ...]], ...] = (
            ("POST", "/api/person-groups", {"name": "New"}, ("name", "parent_id", "parent_name", "description")),
            ("PATCH", group, {}, ("name", "description", "parent_id", "parent_name")),
            ("POST", f"{group}/members", {}, ("person_id",)),
            ("POST", "/api/playlists", {}, ("title", "description", "original_url")),
            ("PATCH", playlist, {}, ("title", "description", "original_url")),
            ("POST", "/api/folders", {"title": "New"}, ("title", "description", "parent_id")),
            ("PATCH", folder, {}, ("title", "description", "private_notes", "parent_id")),
            ("POST", "/api/tags", {"name": "new"}, ("name", "color")),
            ("POST", "/api/tags/merge", {"source_tag_id": self.tag, "target_tag_id": self.tag},
             ("source_tag_id", "target_tag_id")),
            ("POST", f"{tag}/aliases", {}, ("alias",)),
            ("POST", f"/api/works/{self.work}/tags", {}, ("tag_id",)),
            ("POST", f"{folder}/tags", {}, ("tag_id",)),
            ("POST", "/api/persons", {}, tuple(SYNCED_FIELDS)),
            ("PATCH", person, {}, tuple(SYNCED_FIELDS)),
        )
        before = self.stored()
        for method, path, body, fields in cases:
            for field in fields:
                for value in WRONG:
                    with self.subTest(method=method, path=path, field=field, value=value):
                        refused = self.refused(self.send(method, path, {**body, field: value}), 400)
                        self.assertEqual(refused["code"], "invalid_request")
        for work_ids in ("a", [5], {"x": 1}, None):
            with self.subTest(work_ids=work_ids):
                self.refused(self.send("POST", f"{playlist}/reorder", {"work_ids": work_ids}), 400)
        for group_ids in ("a", [5], [None], {"x": 1}):
            with self.subTest(group_ids=group_ids):
                self.refused(self.send("PATCH", person, {"group_ids": group_ids}), 400)
        for position in (True, False, ["a"], {"x": 1}):
            with self.subTest(position=position):
                self.refused(self.send("POST", f"{playlist}/items", {"work_id": self.work, "position": position}), 400)
        self.assertEqual(self.stored(), before)

    def test_a_credit_with_an_order_index_that_is_no_integer_is_refused(self) -> None:
        role = {"person_id": self.person, "role_type": "Author"}
        self.ok(self.send("POST", "/api/roles", {**role, "work_id": self.work, "credit_name": "A. Example"}))
        work = f"/api/works/{self.work}"
        before = self.ok(self.get(work))
        for order_index in (True, False, 1.5, "1.5", "first", ["a"], {"x": 1}):
            with self.subTest(order_index=order_index):
                self.refused(self.send("PATCH", f"{work}/roles",
                                       {**role, "credit_name": "Changed", "order_index": order_index}), 400)
        self.assertEqual(self.ok(self.get(work)), before)
        for order_index in (0, "0", "", None):
            with self.subTest(order_index=order_index):
                self.ok(self.send("PATCH", f"{work}/roles",
                                  {**role, "credit_name": "A. Example", "order_index": order_index}))

    def test_a_position_that_is_not_a_number_still_files_the_work_last(self) -> None:
        second = str(self.ok(self.send("POST", "/api/works", {"title": "Second"}))["id"])
        items = f"/api/playlists/{self.playlist}/items"
        for work_id, position in ((self.work, "end"), (second, 0), (second, None)):
            self.ok(self.send("POST", items, {"work_id": work_id, "position": position}))

    def test_null_still_clears_an_optional_field(self) -> None:
        for path, field in ((f"/api/person-groups/{self.group}", "description"),
                            (f"/api/playlists/{self.playlist}", "description"),
                            (f"/api/folders/{self.folder}", "description")):
            with self.subTest(path=path):
                self.assertEqual(self.ok(self.get(path))[field], "About")
                self.ok(self.send("PATCH", path, {field: None}))
                self.assertFalse(self.ok(self.get(path))[field])

    def test_removing_an_unknown_role_is_refused(self) -> None:
        roles = f"/api/works/{self.work}/roles?person_id={self.person}&role_type="
        self.ok(self.send("POST", "/api/roles",
                          {"work_id": self.work, "person_id": self.person, "role_type": "Author"}))
        for role_type in ("Bogus", "author"):
            with self.subTest(role_type=role_type):
                self.refused(self.send("DELETE", roles + role_type), 400)
        self.ok(self.send("DELETE", roles + "Author"))
