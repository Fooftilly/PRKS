"""The E2E network guard, without Chromium.

Chromium-level proof (another loopback port and a non-loopback host fail
before a sink sees them) is ``tests.e2e.test_wait_for_async``.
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
    def test_by_default_only_other_loopback_origins_are_routed(self):
        collector, page = _collector()
        page.route.assert_called_once()
        pattern, handler = page.route.call_args.args
        self.assertEqual(handler, collector._on_other_loopback)
        routed = [url for url in LOCAL + OTHER if pattern.search(url)]
        self.assertEqual(routed, [
            "http://127.0.0.1:43211/api",
            "https://127.0.0.1:43210/api",
            "http://localhost:43211/api",
        ], "the proxy refuses the other hosts")
        self.assertTrue(pattern.search("http://127.0.0.1/api"), "a default port is another port")

    def test_another_loopback_origin_is_recorded_and_aborted(self):
        collector, _page = _collector()
        route = mock.Mock()
        route.request.url = "http://127.0.0.1:43211/api"
        collector._on_other_loopback(route)
        route.abort.assert_called_once_with()
        route.continue_.assert_not_called()
        self.assertEqual(collector.external, ["http://127.0.0.1:43211/api"])

    def test_a_network_reply_from_another_origin_is_recorded(self):
        collector, _page = _collector()
        for url in LOCAL + OTHER:
            for address in (None, {"ipAddress": "192.0.2.1", "port": 80}):
                response = mock.Mock(url=url, status=200)
                response.request.method = "GET"
                response.server_addr.return_value = address
                collector._on_response(response)
        self.assertEqual(collector.external, list(OTHER), "a routed reply has no server address")

    def test_only_a_request_the_guard_proxy_refused_counts_as_external(self):
        collector, _page = _collector()
        for url in LOCAL + OTHER:
            for error in ("net::ERR_PROXY_CONNECTION_FAILED", "net::ERR_FAILED"):
                request = mock.Mock(url=url, method="GET", failure={"errorText": error})
                collector._on_failed(request)
        self.assertEqual(collector.external, [u for u in OTHER if not u.startswith("blob:")])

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
