"""The route table and the dispatcher's JSON body rules (#1424), without a server."""

from __future__ import annotations

import contextlib
import json
import os
import sys
import unittest
from unittest import mock
from typing import Any

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PROJECT_DIR not in sys.path:
    sys.path.insert(0, _PROJECT_DIR)

from run_tests import apply_isolated_test_env  # noqa: E402

apply_isolated_test_env(_PROJECT_DIR)

from backend.web.app import App, served_routes  # noqa: E402
from backend.web import upload_body  # noqa: E402
from backend.web.dispatch import (  # noqa: E402
    CONTENT_SECURITY_POLICY, SANDBOXED_POLICY, BodyRefused, decode_json, finalize, read_json_object,
)
from backend.web.http import Headers, Request, Response, accepts_gzip, json_response  # noqa: E402
from backend.web.routing import Body, Match, NoRoute, Outcome, RouteTable, route  # noqa: E402

_OUTCOME = Outcome.UNPROTECTED


def _answer(_req: Request) -> Response:
    return Response(200)


class RouteTableTests(unittest.TestCase):
    def setUp(self) -> None:
        self.table = RouteTable((
            route("GET", "/api/works/{work_id}", _answer),
            route("PATCH", "/api/works/{work_id}", _answer, outcome=_OUTCOME),
            route("GET", "/api/works/recent", _answer),
            route("POST", "/api/works/bulk", _answer, outcome=_OUTCOME),
            route("GET", "/api/pdfs/{filename:path}", _answer),
        ))

    def test_a_literal_segment_wins_over_a_parameter(self) -> None:
        found = self.table.resolve("GET", "/api/works/recent")
        assert isinstance(found, Match)
        self.assertEqual((found.route.pattern, found.params), ("/api/works/recent", {}))
        found = self.table.resolve("GET", "/api/works/W-1")
        assert isinstance(found, Match)
        self.assertEqual(found.params, {"work_id": "W-1"})

    def test_a_rest_parameter_takes_the_whole_tail(self) -> None:
        found = self.table.resolve("GET", "/api/pdfs/nested/a.pdf")
        assert isinstance(found, Match)
        self.assertEqual(found.params, {"filename": "nested/a.pdf"})
        self.assertEqual(self.table.resolve("GET", "/api/pdfs/"), NoRoute())

    def test_an_unknown_path_is_404_and_a_known_one_names_its_methods(self) -> None:
        self.assertEqual(self.table.resolve("GET", "/api/nothing"), NoRoute())
        self.assertEqual(self.table.resolve("GET", "/api/works/W-1/extra"), NoRoute())
        self.assertEqual(self.table.resolve("DELETE", "/api/works/W-1"), NoRoute(("GET", "PATCH")))

    def test_a_literal_endpoint_does_not_take_the_methods_of_a_parameter_route(self) -> None:
        self.assertEqual(self.table.resolve("DELETE", "/api/works/bulk"), NoRoute(("POST",)))
        self.assertEqual(self.table.resolve("PATCH", "/api/works/recent"), NoRoute(("GET",)))
        self.assertEqual(self.table.resolve("GET", "/api/works/bulk"), NoRoute(("POST",)))

    def test_a_literal_star_is_not_a_rest_parameter(self) -> None:
        table = RouteTable((route("GET", "/api/files/*", _answer), route("POST", "/api/files/{name:path}", _answer, outcome=_OUTCOME)))
        self.assertNotEqual(table.routes[0].shape(), table.routes[1].shape())
        self.assertEqual(table.resolve("POST", "/api/files/*"), NoRoute(("GET",)))
        found = table.resolve("POST", "/api/files/a/b")
        assert isinstance(found, Match)
        self.assertEqual(found.params, {"name": "a/b"})

    def test_an_empty_segment_is_no_parameter(self) -> None:
        self.assertEqual(self.table.resolve("GET", "/api/works/"), NoRoute())

    def test_a_duplicate_route_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            RouteTable((route("GET", "/api/a/{x}", _answer), route("GET", "/api/a/{y}", _answer)))

    def test_a_write_reads_json_unless_it_says_otherwise(self) -> None:
        self.assertIs(route("POST", "/a", _answer, outcome=_OUTCOME).body_kind, Body.JSON)
        self.assertIs(route("GET", "/a", _answer).body_kind, Body.NONE)
        self.assertIs(route("POST", "/a", _answer, Body.STREAM, outcome=_OUTCOME).body_kind, Body.STREAM)

    def test_the_served_table_builds(self) -> None:
        # Building it refuses a duplicate; every route lives under /api/, is a probe or receives CSP reports.
        table = served_routes()
        for one in table.routes:
            self.assertTrue(one.pattern.startswith("/api/") or one.pattern in ("/healthz", "/readyz", "/csp-report"),
                            one.pattern)


# Mutations without a recovery contract yet (#822). A route leaves this list
# when its family gains one; no route joins it.
_UNPROTECTED = frozenset({
    "POST /api/arguments", "POST /api/backups/progress", "POST /api/backups/restore", "POST /api/backups/stage",
    "POST /api/concepts", "POST /api/folders", "POST /api/folders/{folder_id}/works",
    "POST /api/folders/{owner_id}/tags", "POST /api/person-groups", "POST /api/person-groups/{group_id}/members",
    "POST /api/persons", "POST /api/playlists", "POST /api/playlists/{playlist_id}/items", "POST /api/positions",
    "POST /api/processing-items", "POST /api/publishers/{publisher_id}/aliases",
    "POST /api/roles", "POST /api/tags/merge", "POST /api/tags/{tag_id}/aliases",
    "POST /api/works/bulk", "POST /api/works/linearize-existing-pdfs", "POST /api/works/reindex-pdf-text",
    "POST /api/works/{owner_id}/tags", "POST /api/works/{work_id}/annotations/adopt",
    "POST /api/works/{work_id}/opened", "POST /api/works/{work_id}/pdf",
})
_KEYED = frozenset({
    "POST /api/note-templates",
    "POST /api/works", "POST /api/works/import", "POST /api/works/{work_id}/merge",
    "POST /api/persons/{person_id}/merge", "POST /api/projects", "POST /api/projects/{project_id}/questions",
    "POST /api/passages", "POST /api/saved-views", "POST /api/citation-styles", "POST /api/members",
    "POST /api/members/{user_id}/setup-code",
})


class RouteOutcomeTests(unittest.TestCase):
    """Every mutation route declares how a client learns an outcome it did not receive (#822)."""

    def test_a_mutation_route_must_declare_its_outcome_and_no_other_route_may(self) -> None:
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            with self.subTest(method=method), self.assertRaises(ValueError):
                route(method, "/api/a", _answer)
        with self.assertRaises(ValueError):
            route("GET", "/api/a", _answer, outcome=Outcome.IDEMPOTENT)

    def test_the_routes_without_a_recovery_contract_only_shrink(self) -> None:
        table = served_routes()
        found = {o: {f"{r.method} {r.pattern}" for r in table.routes if r.outcome is o} for o in Outcome}
        self.assertEqual(found[Outcome.UNPROTECTED], _UNPROTECTED)
        self.assertEqual(found[Outcome.KEYED], _KEYED)

    def test_backup_download_every_restore_and_every_membership_change_need_a_step_up(self) -> None:
        table = served_routes()
        self.assertEqual({f"{r.method} {r.pattern}" for r in table.routes if r.step_up}, {
            "GET /api/backups/download", "POST /api/backups/restore", "POST /api/backups/bring-back",
            *(f"{r.method} {r.pattern}" for r in table.routes
              if r.pattern.startswith("/api/members") and r.method != "GET"),
        })
        self.assertTrue(any(r.pattern.startswith("/api/members") and r.method == "DELETE" for r in table.routes))


class PublicPathTests(unittest.TestCase):
    """A path outside ``/api/`` never reaches an API handler without admission."""

    def setUp(self) -> None:
        from backend.api import health

        self.calls: list[str] = []

        def secret(req: Request) -> Response:
            self.calls.append(req.path)
            return Response(200, [("Content-Length", "6")], b"secret")

        routes = RouteTable((route("GET", "/api/storage-status", secret), *health.ROUTES))
        self.app = App(routes=routes, bind_host="127.0.0.1", frontend_dir=_PROJECT_DIR + "/no-such-frontend")

    def get(self, path: str) -> Response:
        from backend.web.dispatch import dispatch

        return dispatch(Request("GET", path, "", Headers([("Host", "127.0.0.1")]), self.app))

    def test_an_encoded_api_prefix_is_not_routed(self) -> None:
        for path in ("/%61pi/storage-status", "/%61%70%69/storage-status", "/%2Fapi/storage-status",
                     "//api/storage-status", "/%61pi/storage-status/"):
            with self.subTest(path=path):
                response = self.get(path)
                self.assertNotEqual(response.body, b"secret")
        self.assertEqual(self.calls, [])

    def test_an_api_path_without_identity_is_refused(self) -> None:
        self.assertEqual(self.get("/api/storage-status").status, 503)
        self.assertEqual(self.calls, [])

    def test_an_encoded_probe_is_still_a_probe(self) -> None:
        self.assertEqual(self.get("/%68ealthz/").body, b"ok")


class ConditionalAndEncodingTests(unittest.TestCase):
    def request(self, *headers: tuple[str, str]) -> Request:
        return Request("GET", "/api/x", "", Headers(list(headers)), App())

    def test_every_if_none_match_line_counts(self) -> None:
        req = self.request(("If-None-Match", '"v1"'), ("If-None-Match", '"v2"'))
        self.assertTrue(req.if_none_match('"v2"'))
        self.assertFalse(req.if_none_match('"v3"'))

    def test_every_private_answer_is_sent_no_store_whatever_its_handler_set(self) -> None:
        req = self.request(("If-None-Match", '"v1"'))
        held = json_response(req, 200, {}, etag='"v1"')
        image = Response(200, [("Content-Type", "image/webp"), ("Cache-Control", "public, max-age=86400")])
        page = Response(200, [("Content-Type", "text/html; charset=utf-8"), ("Cache-Control", "private")])
        for label, answer, policy in (("304", held, SANDBOXED_POLICY), ("image", image, SANDBOXED_POLICY),
                                      ("page", page, CONTENT_SECURITY_POLICY),
                                      ("no type", Response(204), SANDBOXED_POLICY)):
            with self.subTest(label):
                sent = finalize(self.request(), answer)
                self.assertEqual([v for k, v in sent.headers if k == "Cache-Control"], ["no-store"])
                self.assertEqual(sent.header("Content-Security-Policy"), policy)
        self.assertEqual(held.status, 304)

    def test_a_frontend_file_keeps_its_own_cache_policy_and_page_policy(self) -> None:
        answer = Response(200, [("Content-Type", "text/javascript; charset=utf-8"),
                                ("Cache-Control", "public, max-age=0, must-revalidate")], public=True)
        sent = finalize(self.request(), answer)
        self.assertEqual([v for k, v in sent.headers if k == "Cache-Control"], ["public, max-age=0, must-revalidate"])
        self.assertEqual(sent.header("Content-Security-Policy"), CONTENT_SECURITY_POLICY)

    def test_gzip_honours_accept_encoding_weights(self) -> None:
        for header, expected in (("gzip", True), ("gzip, deflate, br", True), ("GZIP;q=0.5", True),
                                 ("gzip;q=0, identity;q=1", False), ("identity", False), ("", False),
                                 ("*", True), ("*;q=0", False), ("gzip;q=0, *", False), ("br, *;q=0.1", True),
                                 ("gzip;q=bad", False)):
            with self.subTest(header=header):
                self.assertIs(accepts_gzip(header), expected)


class _Body:
    def __init__(self, payload: bytes) -> None:
        self.payload = payload
        self.consumed = False

    def read(self, size: int = -1) -> bytes:
        self.consumed = True
        return self.payload

    def read1(self, size: int = -1) -> bytes:
        return self.read(size)

    def settimeout(self, value: object) -> None:
        pass

    def gettimeout(self) -> None:
        return None


class _FragmentedBody(_Body):
    def __init__(self, chunks: list[bytes]) -> None:
        super().__init__(b"".join(chunks))
        self.chunks = chunks
        self.reads = 0
        self.timeouts: list[float] = []

    def read1(self, size: int = -1) -> bytes:
        self.reads += 1
        if not self.chunks:
            return b""
        chunk = self.chunks.pop(0)
        if size >= 0 and len(chunk) > size:
            self.chunks.insert(0, chunk[size:])
            chunk = chunk[:size]
        return chunk

    def settimeout(self, value: object) -> None:
        assert isinstance(value, float)
        self.timeouts.append(value)


def _request(payload: bytes, content_type: str = "application/json") -> Request:
    headers = [("Content-Type", content_type), ("Content-Length", str(len(payload)))]
    return Request("POST", "/api/x", "", Headers(headers), App(), body=_Body(payload))


class JsonBodyTests(unittest.TestCase):
    def refusal(self, request: Request) -> tuple[int, bytes]:
        with self.assertRaises(BodyRefused) as caught:
            read_json_object(request)
        return caught.exception.response.status, caught.exception.response.body

    def test_an_object_is_read_once(self) -> None:
        request = _request(b'{"a": [1, 2.5, "\\ud83d\\ude00"]}')
        read_json_object(request)
        self.assertEqual(request.data, {"a": [1, 2.5, "\U0001f600"]})
        self.assertFalse(request.json_absent)

    def test_fragmented_json_arriving_before_the_deadline_is_read(self) -> None:
        request = _request(b'{"a": 1}')
        body = _FragmentedBody([b'{"', b'a":', b" 1}"])
        request.body = body
        with mock.patch.multiple(upload_body, UPLOAD_IDLE_SECONDS=5.0, UPLOAD_GRACE_SECONDS=1.0,
                                 UPLOAD_MIN_BYTES_PER_SECOND=10**12), \
                mock.patch.object(upload_body.time, "monotonic", side_effect=[10.0, 10.1, 10.2, 10.3]):
            read_json_object(request)
        self.assertEqual(request.data, {"a": 1})
        self.assertEqual(body.reads, 3)

    def test_timely_fragments_cannot_extend_the_json_deadline(self) -> None:
        request = _request(b"{}")
        body = _FragmentedBody([b"{", b"}"])
        request.body = body
        with mock.patch.multiple(upload_body, UPLOAD_IDLE_SECONDS=5.0, UPLOAD_GRACE_SECONDS=1.0,
                                 UPLOAD_MIN_BYTES_PER_SECOND=10**12), \
                mock.patch.object(upload_body.time, "monotonic", side_effect=[10.0, 10.5, 11.1]) as clock:
            self.assertEqual(self.refusal(request),
                             (400, b'{"error": "request_read_failed", "code": "invalid_request"}'))
        self.assertEqual(clock.call_count, 3)
        self.assertEqual(body.reads, 1)
        self.assertEqual(len(body.timeouts), 1)
        self.assertLess(body.timeouts[0], 1.0)

    def test_no_body_is_an_empty_object(self) -> None:
        request = _request(b"")
        read_json_object(request)
        self.assertEqual((request.data, request.json_absent), ({}, True))

    def test_no_length_and_no_transfer_encoding_is_an_empty_object(self) -> None:
        request = Request("POST", "/api/x", "", Headers([("Content-Type", "application/json")]), App())
        read_json_object(request)
        self.assertEqual((request.data, request.json_absent), ({}, True))

    def test_a_body_shorter_than_its_length_is_400(self) -> None:
        headers = Headers([("Content-Type", "application/json"), ("Content-Length", "30")])
        for chunks in ([], [b'{"a": 1}'], [b'{"a"', b": 1}"]):
            with self.subTest(chunks=list(chunks)):
                request = Request("POST", "/api/x", "", headers, App(), body=_FragmentedBody(chunks))
                self.assertEqual(self.refusal(request),
                                 (400, b'{"error": "request_read_failed", "code": "invalid_request"}'))

    def test_json_that_is_not_an_object_is_400(self) -> None:
        for payload in (b"[]", b"null", b'"a"', b"1"):
            with self.subTest(payload=payload):
                self.assertEqual(self.refusal(_request(payload)),
                                 (400, b'{"error": "JSON object body required", "code": "invalid_request"}'))

    def test_text_that_is_not_json_is_400(self) -> None:
        for payload in (b"{", b'{"a": NaN}', b'{"a": -Infinity}', b'{"a": 1e309}', b'{"a": "\\udc00"}',
                        b"\xff", b"[" * 100_000):
            with self.subTest(payload=payload[:20]):
                self.assertEqual(self.refusal(_request(payload)), (400, b'{"error": "invalid_json", "code": "invalid_request"}'))

    def test_another_media_type_is_415(self) -> None:
        self.assertEqual(self.refusal(_request(b"{}", "text/plain"))[0], 415)

    def test_decode_json_refuses_non_finite_numbers(self) -> None:
        self.assertEqual(decode_json(b"1e308"), 1e308)
        for payload in (b"NaN", b"Infinity", b"1e309", b"-1e400"):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                decode_json(payload)


if __name__ == "__main__":
    unittest.main()


class KeyedDispatchTests(unittest.TestCase):
    """The dispatcher reads a keyed route's key and refuses a success that recorded no outcome."""

    def setUp(self) -> None:
        for patch in (mock.patch("backend.domain.request_outcomes.recall", return_value=1),
                      mock.patch("backend.domain.request_outcomes.fence", return_value=1),
                      mock.patch("backend.domain.request_outcomes.held", return_value=contextlib.nullcontext()),
                      mock.patch.object(Request, "actor", new_callable=mock.PropertyMock, return_value=(None, None))):
            patch.start()
            self.addCleanup(patch.stop)

    def run_keyed(self, handler: Any, *keys: str) -> tuple[Response, Request]:
        from backend.web.dispatch import _run

        table = RouteTable((route("POST", "/api/k/{id}", handler, outcome=Outcome.KEYED),))
        found = table.resolve("POST", "/api/k/1")
        assert isinstance(found, Match)
        payload = b'{"a": 1}'
        headers = [("Content-Type", "application/json"), ("Content-Length", str(len(payload)))]
        request = Request("POST", "/api/k/1", "", Headers([*headers, *(("PRKS-Request-Key", k) for k in keys)]),
                          App(), body=_Body(payload))
        return _run(request, found), request

    def test_a_keyed_route_needs_one_uuid_key(self) -> None:
        one = "00000000-0000-4000-8000-000000000001"
        for keys in ((), ("",), ("not-a-uuid",), (one, one)):
            with self.subTest(keys=keys):
                res, _request = self.run_keyed(_answer, *keys)
                self.assertEqual(res.status, 400)
                self.assertEqual(json.loads(res.body)["code"], "invalid_request")

    def test_the_key_names_the_route_and_body(self) -> None:
        def claim(req: Request) -> Response:
            req.keyed.claimed = True
            return Response(200)

        res, request = self.run_keyed(claim, "00000000-0000-4000-8000-00000000000A")
        self.assertEqual(res.status, 200)
        key = request.keyed
        self.assertEqual((key.key, key.route), ("00000000-0000-4000-8000-00000000000a", "POST /api/k/{id}"))
        _res, again = self.run_keyed(claim, key.key)
        self.assertEqual(again.keyed.request_sha256, key.request_sha256)

    def test_a_recorded_answer_is_returned_before_the_route_runs(self) -> None:
        from backend.domain import request_outcomes

        def recorded(_db: Any, _ctx: Any, key: Any) -> int:
            key.claimed, key.replayed, key.recorded = True, True, {"id": "W1"}
            return 7

        handler = mock.Mock(side_effect=AssertionError("the route ran on a replay"))
        with mock.patch.object(request_outcomes, "recall", side_effect=recorded), \
                mock.patch.object(request_outcomes, "fence", side_effect=AssertionError("fenced a replay")):
            res, request = self.run_keyed(handler, "00000000-0000-4000-8000-000000000001")
        self.assertEqual((res.status, json.loads(res.body), request.library_epoch), (200, {"id": "W1"}, 7))
        handler.assert_not_called()

    def test_the_key_names_the_path_parameters(self) -> None:
        from backend.domain.request_outcomes import request_sha256

        one = request_sha256("POST /api/k/{id}", {"id": "1"}, {"a": 1})
        self.assertNotEqual(one, request_sha256("POST /api/k/{id}", {"id": "2"}, {"a": 1}))
        self.assertEqual(one, request_sha256("POST /api/k/{id}", {"id": "1"}, {"a": 1}))

    def test_the_key_hashes_canonical_json(self) -> None:
        import hashlib
        import json

        from backend.domain.request_outcomes import request_sha256

        body = {"z": [1, 2.5, None, True, "é\"\\\n"], "a": {"y": "x" * 70000 + "ü", "b": []}, "m": {}}
        canonical = json.dumps(
            {"route": "POST /api/k", "params": {"id": "1"}, "body": body},
            sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        )
        self.assertEqual(
            request_sha256("POST /api/k", {"id": "1"}, body),
            hashlib.sha256(canonical.encode("utf-8")).hexdigest(),
        )

    def test_a_large_body_value_is_hashed_without_a_whole_copy(self) -> None:
        import tracemalloc

        from backend.domain.request_outcomes import request_sha256

        body = {"pdf": "A" * (32 << 20)}
        tracemalloc.start()
        try:
            request_sha256("POST /api/works/upload", {}, body)
            _current, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertLess(peak, 4 << 20)

    def test_a_success_that_recorded_no_outcome_is_an_error(self) -> None:
        with self.assertLogs("prks.server", "ERROR"):
            res, _request = self.run_keyed(_answer, "00000000-0000-4000-8000-000000000001")
        self.assertEqual(res.status, 500)
