"""The E2E network guard, without Chromium.

Chromium-level proof (another port and a non-loopback host fail before a sink
sees them) is ``tests.e2e.test_wait_for_async``.
"""
from __future__ import annotations

import unittest
from unittest import mock

from tests.e2e import harness
from tests.e2e.harness import PageCollector


ORIGIN = "http://127.0.0.1:43210"
LOCAL = (
    ORIGIN,
    ORIGIN + "/api/works?x=1",
    "http://localhost:43210/api/works",
    "http://[::1]:43210/assets/app.js",
    "blob:http://127.0.0.1:43210/abc",
    "data:text/plain,x",
)
OTHER = (
    "https://example.invalid/file.js",
    "http://127.0.0.1:43211/api",
    "https://127.0.0.1:43210/api",
    "http://127.0.0.1:43210.evil.test/api",
    "http://127.0.0.1:43210@evil.test/api",
    "http://localhost:43211/api",
)


def _collector(*, route_external=False):
    page = mock.Mock()
    return PageCollector(page, ORIGIN, route_external=route_external), page


class NetworkGuardProxyTests(unittest.TestCase):
    def test_the_browser_bypasses_loopback_only(self):
        self.assertEqual(harness.network_guard_proxy(), {
            "server": "http://127.0.0.1:9",
            "bypass": "127.0.0.1,localhost,[::1]",
        })


class CollectorTests(unittest.TestCase):
    def test_the_collector_listens_and_never_routes_by_default(self):
        _collector_, page = _collector()
        page.route.assert_not_called()
        events = [call.args[0] for call in page.on.call_args_list]
        self.assertIn("request", events)

    def test_requests_to_another_origin_are_recorded(self):
        collector, _page = _collector()
        for url in LOCAL + OTHER:
            request = mock.Mock()
            request.url = url
            collector._on_request(request)
        self.assertEqual(collector.external, list(OTHER))

    def test_the_route_aborts_other_origins_and_continues_local_ones(self):
        collector, page = _collector(route_external=True)
        page.route.assert_called_once_with("**/*", collector._on_route)
        for url in LOCAL + OTHER:
            with self.subTest(url=url):
                route = mock.Mock()
                route.request.url = url
                collector._on_route(route)
                if url in OTHER:
                    route.abort.assert_called_once_with()
                    route.continue_.assert_not_called()
                else:
                    route.continue_.assert_called_once_with()
                    route.abort.assert_not_called()

    def test_an_abort_failure_never_continues_the_request(self):
        collector, _page = _collector(route_external=True)
        route = mock.Mock()
        route.request.url = "https://example.invalid/private-data"
        route.abort.side_effect = RuntimeError("abort failed")
        with self.assertRaisesRegex(RuntimeError, "abort failed"):
            collector._on_route(route)
        route.continue_.assert_not_called()


if __name__ == "__main__":
    unittest.main()
