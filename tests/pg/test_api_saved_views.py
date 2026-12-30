"""Independent unit tests for the Saved Views HTTP controller.

These answer requests through the served route table
(``tests.route_calls.call_route``), with no threaded HTTP server; the
request's context is the actor the test is bound to.
"""

from __future__ import annotations

import unittest
import uuid
from typing import Any, Optional

from backend.domain.request_outcomes import RequestClosed, RequestKeyReused
from tests.route_calls import call_route
from tests.pg.test_saved_views import SavedViewTestCase

_SEARCH = {"mode": "advanced", "q": "culture", "tag": "", "author": "Adorno", "publisher": "", "copy_kind": "", "copy_place": ""}


class TestSavedViewsApiController(SavedViewTestCase):
    def call(self, method: str, target: str, body: Any = None, request_key: Optional[str] = None) -> tuple[int, Any]:
        return call_route(self.library, method, target, body, request_key=request_key)

    def test_crud_via_controller(self):
        status, body = self.call("POST", "/api/saved-views", {"name": "Industry", "search": _SEARCH})
        self.assertEqual(status, 201)
        vid = body["id"]
        self.assertTrue(vid.startswith("SV-"))

        status, body = self.call("GET", "/api/saved-views")
        self.assertEqual(status, 200)
        self.assertTrue(any(v["id"] == vid for v in body))

        status, body = self.call("GET", f"/api/saved-views/{vid}")
        self.assertEqual((status, body["id"]), (200, vid))
        # The id segment is percent-decoded once.
        status, body = self.call("GET", f"/api/saved-views/{vid.replace('-', '%2D', 1)}")
        self.assertEqual((status, body["id"]), (200, vid))

        status, body = self.call("PATCH", f"/api/saved-views/{vid}", {"base_revision": 0, "name": "Renamed"})
        self.assertEqual((status, body["name"]), (200, "Renamed"))

        self.assertEqual(self.call("DELETE", f"/api/saved-views/{vid}"), (200, {"status": "deleted"}))
        self.assertEqual(self.call("GET", f"/api/saved-views/{vid}")[0], 404)

    def test_validation_errors_mapped(self):
        self.assertEqual(self.call("POST", "/api/saved-views", ["not", "object"]),
                         (400, {"error": "JSON object body required", "code": "invalid_request"}))
        status, _ = self.call("POST", "/api/saved-views", {"name": "", "search": {"mode": "all", "q": "x"}})
        self.assertEqual(status, 400)
        self.assertEqual(self.call("PATCH", "/api/saved-views/SV-missing", {"base_revision": 0, "name": "Nope"})[0], 404)
        self.assertEqual(self.call("PATCH", "/api/saved-views/SV-missing", {"base_revision": 0}),
                         (400, {"error": "Nothing to update."}))

    def test_a_keyed_create_answers_its_first_create_again(self) -> None:
        key = str(uuid.uuid4())
        status, first = self.call("POST", "/api/saved-views", {"name": "Once", "search": _SEARCH}, key)
        self.assertEqual(status, 201)
        self.assertEqual(self.call("POST", "/api/saved-views", {"name": "Once", "search": _SEARCH}, key), (200, first))
        self.assertEqual(self.names(), ["Once"])
        with self.assertRaises(RequestKeyReused):
            self.call("POST", "/api/saved-views", {"name": "Other", "search": _SEARCH}, key)
        self.assertEqual(self.call("POST", f"/api/request-outcomes/{key}/close"),
                         (200, {"request_key": key, "outcome": "committed", "route": "POST /api/saved-views",
                                "response": first}))

    def test_a_closed_key_creates_nothing(self) -> None:
        key = str(uuid.uuid4())
        self.assertEqual(self.call("POST", f"/api/request-outcomes/{key}/close"),
                         (200, {"request_key": key, "outcome": "closed"}))
        with self.assertRaises(RequestClosed):
            self.call("POST", "/api/saved-views", {"name": "Late", "search": _SEARCH}, key)
        self.assertEqual(self.names(), [])

    def test_a_refused_create_leaves_its_key_unused(self) -> None:
        self.call("POST", "/api/saved-views", {"name": "Taken", "search": _SEARCH})
        key = str(uuid.uuid4())
        self.assertEqual(self.call("POST", "/api/saved-views", {"name": "Taken", "search": _SEARCH}, key)[0], 409)
        self.assertEqual(self.call("POST", f"/api/request-outcomes/{key}/close"),
                         (200, {"request_key": key, "outcome": "closed"}))
        self.assertEqual(self.names(), ["Taken"])


if __name__ == "__main__":
    unittest.main()
