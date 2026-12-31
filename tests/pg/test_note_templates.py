"""Note templates: the routes, the owner of a template and the backup (#2386)."""

from __future__ import annotations

import uuid
from typing import Any
from unittest import mock

from backend.domain.identity.request_context import RequestContext
from backend.domain.notes import templates
from backend.domain.request_outcomes import RequestKey
from tests.pg.scope_fixtures import ScopeTestCase
from tests.pg.server_api_fixtures import ServerApiTestCase

_PATH = "/api/note-templates"


class NoteTemplateTests(ServerApiTestCase):
    def add(self, name: str = "Reading", body: str = "## Claim\n") -> dict[str, Any]:
        return self.ok(self.send("POST", _PATH, {"name": name, "body": body}), 201)

    def listed(self) -> list[dict[str, Any]]:
        return self.ok(self.get(_PATH))

    def test_create_change_and_delete(self) -> None:
        made = self.add("  Close   reading ", "# {{title}}\n\n## Claim\n")
        self.assertRegex(made["id"], r"^NT-[0-9A-F]{32}$")
        self.assertEqual((made["name"], made["body"], made["revision"]),
                         ("Close reading", "# {{title}}\n\n## Claim\n", 0))
        archive = self.add("archive", "x")
        self.assertEqual(self.listed(), [archive, made])
        path = f"{_PATH}/{made['id']}"
        edit = {"base_revision": 0, "name": "Letters", "body": "## Hands"}
        changed = self.ok(self.send("PATCH", path, edit))
        self.assertEqual((changed["name"], changed["body"], changed["revision"]), ("Letters", "## Hands", 1))
        self.assertEqual(self.refused(self.send("PATCH", path, edit), 409)["code"], "revision_conflict")
        self.assertEqual(self.ok(self.send("DELETE", path)), {"status": "deleted"})
        self.refused(self.send("DELETE", path), 404)
        self.refused(self.send("PATCH", path, {**edit, "base_revision": 1}), 404)
        self.assertEqual(self.listed(), [archive])

    def test_a_create_sent_again_makes_one_template(self) -> None:
        headers = [("PRKS-Request-Key", str(uuid.uuid4()))]
        body = {"name": "Once", "body": "x"}
        first = self.ok(self.send("POST", _PATH, body, headers=headers), 201)
        self.assertEqual(self.ok(self.send("POST", _PATH, body, headers=headers)), first)
        self.assertEqual(self.listed(), [first])

    def test_what_cannot_be_a_template_is_refused(self) -> None:
        made = self.add()
        for name, body in ((None, "x"), (" ", "x"), ("n" * 81, "x"), ("a\x07", "x"), (7, "x"),
                           ("Name", None), ("Name", " \n"), ("Name", "a\x00"), ("Name", 7),
                           ("Name", "é" * (templates.BODY_MAX_BYTES // 2) + "x")):
            with self.subTest(name=str(name)[:9], body=str(body)[:9]):
                self.refused(self.send("POST", _PATH, {"name": name, "body": body}), 400)
                self.refused(self.send("PATCH", f"{_PATH}/{made['id']}",
                                       {"base_revision": 0, "name": name, "body": body}), 400)
        for base in (None, "0", True, -1):
            self.refused(self.send("PATCH", f"{_PATH}/{made['id']}",
                                   {"base_revision": base, "name": "Name", "body": "x"}), 400)
        self.assertEqual(self.listed(), [made])
        self.add("Longest", "é" * (templates.BODY_MAX_BYTES // 2))

    def test_the_number_of_templates_has_a_limit(self) -> None:
        for index in range(templates.TEMPLATES_MAX):
            self.add(f"Template {index}")
        self.refused(self.send("POST", _PATH, {"name": "One more", "body": "x"}), 409)
        self.assertEqual(len(self.listed()), templates.TEMPLATES_MAX)

    def test_a_template_belongs_to_the_user_who_made_it(self) -> None:
        mine = self.add("Mine", "private")
        path = f"{_PATH}/{mine['id']}"
        owner = self.cookies
        self.user("Editor", library=self.lib, role="editor")
        self.cookies = self.session_cookie("Editor")
        self.assertEqual(self.listed(), [])
        self.refused(self.send("PATCH", path, {"base_revision": 0, "name": "Taken", "body": "x"}), 404)
        self.refused(self.send("DELETE", path), 404)
        theirs = self.add("Theirs")
        self.assertEqual(self.listed(), [theirs])
        self.cookies = owner
        self.assertEqual(self.listed(), [mine])


class NoteTemplateLibraryTests(ScopeTestCase):
    def test_a_user_of_two_libraries_adds_to_the_open_one_only(self) -> None:
        user = self.member("Both", "owner")
        self.join(user, self.lib_b, "owner")
        first, second = self.ctx(user, self.lib_a), self.ctx(user, self.lib_b)

        def add(ctx: RequestContext, name: str) -> dict[str, Any]:
            return templates.create(self.db, ctx, name, "x", RequestKey(str(uuid.uuid4()), _PATH, "0" * 64))

        with mock.patch.object(templates, "TEMPLATES_MAX", 1):
            mine = add(first, "First")
            other = add(second, "Second")
            with self.assertRaises(templates.TemplateRefused):
                add(first, "Third")
        self.assertEqual(templates.listing(self.db, first), [mine])
        self.assertEqual(templates.listing(self.db, second), [other])
