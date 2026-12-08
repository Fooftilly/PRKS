"""The shared GitHub API transport: rate limits, retries, budgets and usage records."""

from __future__ import annotations

import email.message
import io
import json
import random
import unittest
import urllib.error
import urllib.request
import urllib.response
from typing import Any
from unittest import mock

from scripts.ci import github_api as api

NOW = 1_800_000_000.0


def _headers(**values: Any) -> email.message.Message:
    message = email.message.Message()
    for name, value in values.items():
        message[name.replace("_", "-")] = str(value)
    return message


class _Answer(io.BytesIO):
    def __init__(self, status: int, payload: Any, headers: email.message.Message | None = None) -> None:
        super().__init__(json.dumps(payload).encode() if payload is not None else b"")
        self.status = status
        self.headers = headers or _headers()


def _error(status: int, payload: Any = None, **headers: Any) -> urllib.error.HTTPError:
    body = io.BytesIO(json.dumps(payload or {"message": "x"}).encode())
    return urllib.error.HTTPError("https://api.github.com/x", status, "x", _headers(**headers), body)


class Server:
    """Answers queued in order; records each request."""

    def __init__(self, *answers: Any) -> None:
        self.answers = list(answers)
        self.sent: list[urllib.request.Request] = []

    def __call__(self, request: urllib.request.Request, timeout: float) -> Any:
        self.sent.append(request)
        answer = self.answers.pop(0)
        if isinstance(answer, BaseException):
            raise answer
        return answer


class Clock:
    def __init__(self) -> None:
        self.now = NOW
        self.slept: list[float] = []

    def time(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.now += seconds


def _transport(server: Server, clock: Clock, **policy: Any) -> api.Transport:
    return api.Transport("secret-token", opener=server, sleep=clock.sleep, clock=clock.time,
                         rng=random.Random(1), policy=api.Policy(**policy))


def _ok(payload: Any = None, **headers: Any) -> _Answer:
    return _Answer(200, {"ok": True} if payload is None else payload, _headers(**headers))


class ClassifyTests(unittest.TestCase):
    def test_primary_secondary_and_permission_failures_differ(self):
        primary = _headers(x_ratelimit_remaining=0, x_ratelimit_reset=int(NOW) + 600)
        self.assertEqual(api.classify(403, primary, b"", NOW), ("primary-rate-limit", NOW + 600))
        self.assertEqual(api.classify(429, primary, b"", NOW), ("primary-rate-limit", NOW + 600))
        self.assertEqual(api.classify(403, _headers(retry_after=30), b"", NOW), ("secondary-rate-limit", NOW + 30))
        secondary = b'{"message": "You have exceeded a secondary rate limit."}'
        self.assertEqual(api.classify(403, _headers(x_ratelimit_remaining=4000), secondary, NOW),
                         ("secondary-rate-limit", NOW + api.SECONDARY_DEFAULT_WAIT))
        self.assertEqual(api.classify(429, _headers(), b"", NOW), ("secondary-rate-limit", NOW + 60))
        self.assertEqual(api.classify(403, _headers(x_ratelimit_remaining=10), b'{"message": "Resource not '
                                      b'accessible by integration"}', NOW), ("forbidden", None))
        self.assertEqual(api.classify(401, _headers(), b"", NOW), ("auth", None))
        self.assertEqual(api.classify(422, _headers(), b"", NOW), ("invalid", None))
        self.assertEqual(api.classify(502, _headers(), b"", NOW), ("server", None))

    def test_missing_or_malformed_headers_are_unknown(self):
        quota = api.Quota.from_headers(_headers(x_ratelimit_remaining="lots", x_ratelimit_limit="-1",
                                                x_ratelimit_reset="soon", x_ratelimit_resource="core; drop"))
        self.assertEqual(quota, api.Quota())
        self.assertEqual(api.Quota.from_headers(None), api.Quota())
        # A rate-limit message without headers has no known reset.
        self.assertEqual(api.classify(403, _headers(), b'{"message": "API rate limit exceeded"}', NOW),
                         ("primary-rate-limit", None))
        self.assertEqual(api.classify(403, _headers(retry_after="later"), b"", NOW), ("forbidden", None))
        # Non-ASCII digits pass str.isdigit() but are no number.
        self.assertEqual(api.Quota.from_headers(_headers(x_ratelimit_remaining="\u00b2")), api.Quota())
        self.assertEqual(api.classify(403, _headers(retry_after="\u00b2"), b"", NOW), ("forbidden", None))

    def test_graphql_rate_limit_comes_with_status_200(self):
        self.assertTrue(api.graphql_rate_limited({"errors": [{"type": "RATE_LIMITED", "message": "x"}]}))
        self.assertFalse(api.graphql_rate_limited({"errors": [{"type": "NOT_FOUND"}]}))
        self.assertFalse(api.graphql_rate_limited({"data": {}}))

    def test_routes_group_ids_and_shas(self):
        self.assertEqual(api.route("https://api.github.com/repos/o/r/actions/runs/123/jobs?page=2"),
                         "/repos/o/r/actions/runs/{id}/jobs")
        self.assertEqual(api.route("https://api.github.com/repos/o/r/commits/" + "a" * 40 + "/statuses"),
                         "/repos/o/r/commits/{id}/statuses")


class TransportTests(unittest.TestCase):
    def test_a_short_primary_reset_is_awaited_then_the_request_repeats(self):
        clock = Clock()
        server = Server(_error(403, x_ratelimit_remaining=0, x_ratelimit_reset=int(NOW) + 20,
                               x_ratelimit_resource="core"), _ok(x_ratelimit_remaining=4999))
        answer = _transport(server, clock).call("GET", "repos/o/r/pulls")
        self.assertEqual(answer.json(), {"ok": True})
        self.assertEqual(len(server.sent), 2)
        self.assertTrue(20 <= clock.slept[0] <= 21)
        usage = _transport(Server(), clock).usage
        self.assertEqual(usage.total, 0)

    def test_a_far_reset_stops_at_once_with_its_time(self):
        clock = Clock()
        server = Server(_error(403, x_ratelimit_remaining=0, x_ratelimit_reset=int(NOW) + 1800,
                               x_ratelimit_resource="core"))
        transport = _transport(server, clock)
        with self.assertRaises(api.RateLimited) as caught:
            transport.call("GET", "repos/o/r/pulls")
        self.assertEqual((len(server.sent), clock.slept), (1, []))
        self.assertEqual(caught.exception.retry_at, NOW + 1800)
        self.assertIn("resets at", str(caught.exception))
        self.assertIn("core quota", str(caught.exception))
        self.assertEqual(transport.usage.primary_limited, 1)

    def test_secondary_limits_honour_retry_after(self):
        clock = Clock()
        server = Server(_error(429, retry_after=5), _error(403, {"message": "secondary rate limit"}),
                        _ok())
        _transport(server, clock, wait_budget=200).call("GET", "repos/o/r/pulls")
        self.assertEqual(len(server.sent), 3)
        self.assertTrue(5 <= clock.slept[0] <= 6)
        self.assertTrue(60 <= clock.slept[1] <= 61)

    def test_retry_budget_ends_repeated_limits(self):
        clock = Clock()
        server = Server(*[_error(429, retry_after=1) for _ in range(3)])
        with self.assertRaises(api.RateLimited):
            _transport(server, clock, max_attempts=3).call("GET", "repos/o/r/pulls")
        self.assertEqual(len(server.sent), 3)

    def test_spent_rate_limit_waits_leave_later_reads_their_retries(self):
        clock = Clock()
        server = Server(_error(403, retry_after=86), _ok(), _error(502), _error(503), _ok())
        transport = _transport(server, clock, wait_budget=90)
        transport.call("GET", "repos/o/r/pulls")
        self.assertEqual(transport.call("GET", "repos/o/r/pulls").status, 200)
        self.assertEqual(len(server.sent), 5)

    def test_permanent_failures_are_not_repeated(self):
        for status, kind in ((401, "auth"), (403, "forbidden"), (404, "not-found"), (422, "invalid")):
            with self.subTest(status=status):
                server = Server(_error(status, x_ratelimit_remaining=50))
                with self.assertRaises(api.ApiError) as caught:
                    _transport(server, Clock()).call("GET", "repos/o/r/pulls")
                self.assertEqual((caught.exception.kind, len(server.sent)), (kind, 1))
                self.assertFalse(caught.exception.rate_limited)

    def test_temporary_failures_repeat_a_read_with_backoff(self):
        clock = Clock()
        server = Server(_error(502), urllib.error.URLError("reset"), _ok())
        _transport(server, clock).call("GET", "repos/o/r/pulls")
        self.assertEqual(len(server.sent), 3)
        self.assertEqual(len(clock.slept), 2)
        self.assertTrue(all(0 < wait <= 30 for wait in clock.slept))
        self.assertLess(clock.slept[0], 2.01)

    def test_a_change_with_an_unknown_result_is_never_repeated(self):
        for failure in (_error(502), urllib.error.URLError("reset"), ConnectionResetError()):
            with self.subTest(failure=type(failure).__name__):
                server = Server(failure, _ok())
                with self.assertRaises(api.ApiError) as caught:
                    _transport(server, Clock()).call("POST", "repos/o/r/statuses/abc", {"state": "success"})
                self.assertTrue(caught.exception.uncertain)
                self.assertEqual(len(server.sent), 1)

    def test_a_rate_limited_change_is_repeated_because_github_did_not_act(self):
        clock = Clock()
        server = Server(_error(403, retry_after=2), _Answer(201, {}))
        answer = _transport(server, clock).call("POST", "repos/o/r/actions/runs/1/rerun-failed-jobs", {})
        self.assertEqual((answer.status, len(server.sent)), (201, 2))

    def test_a_change_whose_target_can_move_is_not_repeated_after_a_limit(self):
        server = Server(_error(403, retry_after=2), _Answer(201, {}))
        with self.assertRaises(api.RateLimited):
            _transport(server, Clock()).call("POST", "repos/o/r/actions/runs/1/rerun-failed-jobs", {},
                                             repeat_limited=False)
        self.assertEqual(len(server.sent), 1)

    def test_a_graphql_rate_limit_with_status_200_is_a_rate_limit(self):
        limited = _Answer(200, {"errors": [{"type": "RATE_LIMITED"}]},
                          _headers(x_ratelimit_remaining=0, x_ratelimit_reset=int(NOW) + 3000,
                                   x_ratelimit_resource="graphql"))
        transport = _transport(Server(limited), Clock())
        with self.assertRaises(api.RateLimited) as caught:
            transport.call("POST", "https://api.github.com/graphql", {"query": "query{}"}, idempotent=True,
                           graphql=True)
        self.assertEqual(caught.exception.resource, "graphql")

    def test_the_request_budget_stops_a_run(self):
        server = Server(_ok(), _ok())
        transport = _transport(server, Clock(), request_budget=1)
        transport.call("GET", "repos/o/r/pulls")
        with self.assertRaises(api.ApiError) as caught:
            transport.call("GET", "repos/o/r/pulls")
        self.assertEqual((caught.exception.kind, len(server.sent)), ("budget", 1))

    def test_low_quota_is_known_from_earlier_answers(self):
        transport = _transport(Server(_ok(x_ratelimit_remaining=40, x_ratelimit_limit=1000,
                                          x_ratelimit_resource="core")), Clock())
        self.assertFalse(transport.low(50))
        transport.call("GET", "repos/o/r/pulls")
        self.assertTrue(transport.low(50))
        self.assertFalse(transport.low(10))

    def test_a_renewed_quota_window_is_no_longer_low(self):
        transport = _transport(Server(_ok(x_ratelimit_remaining=0, x_ratelimit_limit=5000, x_ratelimit_resource="core"),
                                      _ok(x_ratelimit_remaining=4999, x_ratelimit_limit=5000, x_ratelimit_resource="core")), Clock())
        transport.call("GET", "repos/o/r/pulls")
        self.assertTrue(transport.low(200))
        transport.call("GET", "repos/o/r/pulls")
        self.assertFalse(transport.low(200))
        # The usage record still names the lowest quota of the run.
        self.assertEqual(transport.usage.record("x")["quota"]["job:core"]["remaining"], 0)

    def test_a_redirect_can_be_returned_instead_of_followed(self):
        redirect = _error(302, Location="https://storage.example/zip")
        answer = _transport(Server(redirect), Clock()).call("GET", "repos/o/r/actions/artifacts/1/zip",
                                                             redirect=False)
        self.assertEqual(answer.status, 302)

    def test_the_standard_openers_get_the_body_and_the_timeout_unchanged(self):
        sent: list[tuple[str, Any, float | None]] = []

        def https_open(handler: Any, request: urllib.request.Request) -> Any:
            sent.append((request.get_method(), request.data, request.timeout))
            response: Any = urllib.response.addinfourl(io.BytesIO(b"{}"), _headers(), request.full_url, 200)
            response.msg = "OK"
            return response

        transport = api.Transport("t", sleep=lambda _: None)
        with mock.patch.object(urllib.request.HTTPSHandler, "https_open", https_open):
            transport.call("GET", "repos/o/r/pulls")
            transport.call("POST", "repos/o/r/issues", {"title": "x"})
            transport.call("GET", "repos/o/r/actions/artifacts/1/zip", redirect=False)
        self.assertEqual(sent, [("GET", None, 30), ("POST", b'{"title": "x"}', 30), ("GET", None, 30)])

    def test_only_https_is_accepted(self):
        with self.assertRaises(api.ApiError):
            api.Transport("t", api_url="http://api.example")


class UsageTests(unittest.TestCase):
    def test_the_record_counts_without_secrets_or_bodies(self):
        clock = Clock()
        server = Server(_ok({"secret": "body"}, x_ratelimit_remaining=900, x_ratelimit_limit=1000,
                            x_ratelimit_resource="core"),
                        _error(403, retry_after=1), _ok(x_ratelimit_remaining=899, x_ratelimit_limit=1000,
                                                        x_ratelimit_resource="core"))
        transport = _transport(server, clock)
        transport.call("GET", "repos/o/r/actions/runs/5")
        transport.call("GET", "repos/o/r/actions/runs/6")
        transport.usage.avoid("job lists", 3)
        transport.usage.defer("pull requests not checked")
        stream = io.StringIO()
        record = api.emit_usage(transport.usage, "test", stream=stream)
        self.assertEqual(record["requests"], 3)
        self.assertEqual(record["retries"], 1)
        self.assertEqual(record["secondary_limited"], 1)
        self.assertEqual(record["routes"], {"GET /repos/o/r/actions/runs/{id}": 3})
        self.assertEqual(record["quota"]["job:core"]["remaining"], 899)
        self.assertEqual(record["avoided"], {"job lists": 3})
        line = stream.getvalue()
        self.assertTrue(line.startswith("::notice title=PRKS API usage::{"))
        self.assertNotIn("secret", line)
        self.assertEqual(api.parse_usage(line.split("::", 2)[2]), record)
        self.assertIsNone(api.parse_usage('{"schema": "other"}'))
        self.assertIsNone(api.parse_usage("not json"))
        for field, value in (("credentials", ["job"]), ("requests", -1), ("retries", True), ("wait_seconds", "x"),
                             ("routes", {"r" * 201: 1}), ("quota", {"job:core": {"remaining": "many"}}),
                             ("statuses", {str(n): 1 for n in range(65)}), ("failed", None)):
            with self.subTest(field=field):
                self.assertIsNone(api.parse_usage(json.dumps(dict(record, **{field: value}))))

    def test_reads_use_the_app_token_and_writes_the_job_token(self):
        self.assertEqual(api.tokens_from_env({"GITHUB_TOKEN": "job"}), ("job", "job", "job"))
        self.assertEqual(api.tokens_from_env({"GITHUB_TOKEN": "job", api.READ_TOKEN_ENV: "app"}),
                         ("app", "job", "app"))
        # An unset or empty App token output falls back to the job token.
        self.assertEqual(api.tokens_from_env({"GITHUB_TOKEN": "job", api.READ_TOKEN_ENV: ""}),
                         ("job", "job", "job"))


if __name__ == "__main__":
    unittest.main()
