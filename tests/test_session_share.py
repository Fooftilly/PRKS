"""Per-session places for costly requests and the per-account error report window (T-API-4)."""

from __future__ import annotations

import asyncio
import unittest

from backend.api.diagnostics import ReportWindows
from backend.api.session import cookie
from backend.web.routing import Cost
from backend.web.session_share import RUNNING, Lane, SessionShares, running, session_cookie_name, session_key

BARE = session_cookie_name(False)
HOST = session_cookie_name(True)


class _Cookies:
    def __init__(self, line: str) -> None:
        self.line = line

    def all(self, name: str) -> list[str]:
        return [self.line] if name == "Cookie" else []


class SessionKeyTests(unittest.TestCase):
    def test_the_names_are_the_ones_authentication_reads(self) -> None:
        self.assertEqual((BARE, HOST), (b"prks_session", b"__Host-prks_session"))

    def test_the_key_is_a_digest_of_the_session_cookie_only(self) -> None:
        bare = session_key([(b"cookie", b"theme=dark; prks_session=abc")], BARE)
        self.assertEqual(len(bare), 64)
        self.assertNotIn("abc", bare)
        self.assertEqual(bare, session_key([(b"Cookie", b"prks_session=abc; other=1")], BARE))
        self.assertNotEqual(bare, session_key([(b"cookie", b"prks_session=abd")], BARE))

    def test_a_cookie_that_authentication_does_not_read_never_changes_the_key(self) -> None:
        secure = session_key([(b"cookie", b"__Host-prks_session=real")], HOST)
        for extra in (b"prks_session=1", b"prks_session=2", b"prks_sessionx=3"):
            with self.subTest(extra=extra):
                self.assertEqual(session_key([(b"cookie", b"__Host-prks_session=real; " + extra)], HOST), secure)
        plain = session_key([(b"cookie", b"prks_session=real")], BARE)
        self.assertEqual(session_key([(b"cookie", b"prks_session=real; __Host-prks_session=9")], BARE), plain)

    def test_every_spelling_that_authentication_reads_as_one_session_is_one_key(self) -> None:
        token = "A" * 43
        key = session_key([(b"cookie", b"prks_session=" + token.encode())], BARE)
        for raw in (b"\xa0", b"\x85", b"\x1c", b"\x1f", b"\t"):
            header = b"prks_session=" + raw + token.encode() + raw + b"; theme=dark"
            with self.subTest(raw=raw):
                request = _Cookies(header.decode("latin-1"))
                self.assertEqual(cookie(request, BARE.decode()), token)  # type: ignore[arg-type]
                self.assertEqual(session_key([(b"cookie", header)], BARE), key)

    def test_no_session_cookie_is_the_empty_key(self) -> None:
        self.assertEqual(session_key([], BARE), "")
        self.assertEqual(session_key([(b"cookie", b"prks_sessionx=abc; theme=dark")], BARE), "")
        self.assertEqual(session_key([(b"cookie", b"prks_session=abc")], HOST), "")
        self.assertEqual(session_key([(b"x-prks-session", b"abc")], BARE), "")


class LaneTests(unittest.TestCase):
    def test_places_go_to_waiting_requests_in_order(self) -> None:
        async def run() -> list[int]:
            lane = Lane()
            order: list[int] = []

            async def one(n: int) -> None:
                await lane.take()
                order.append(n)

            tasks = [asyncio.ensure_future(one(n)) for n in range(RUNNING + 3)]
            await asyncio.sleep(0)
            self.assertEqual(order, list(range(RUNNING)))
            for _ in range(3):
                lane.give()
                await asyncio.sleep(0)
            await asyncio.gather(*tasks)
            return order

        self.assertEqual(asyncio.run(run()), list(range(RUNNING + 3)))

    def test_a_cancelled_wait_holds_no_place(self) -> None:
        async def run() -> bool:
            lane = Lane()
            for _ in range(RUNNING):
                await lane.take()
            waiting = asyncio.ensure_future(lane.take())
            await asyncio.sleep(0)
            lane.give()  # handed to the waiting request
            waiting.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await waiting
            later = asyncio.ensure_future(lane.take())
            await asyncio.sleep(0)
            return later.done()

        self.assertTrue(asyncio.run(run()))


class SessionSharesTests(unittest.TestCase):
    def test_a_session_has_at_most_waiting_costly_requests_across_costs(self) -> None:
        shares = SessionShares(3, threads=16)
        entered = [shares.enter("a", Cost.SEARCH), shares.enter("a", Cost.RENDER), shares.enter("a", Cost.FETCH)]
        self.assertIsNone(shares.enter("a", Cost.SEARCH))
        self.assertIsNotNone(shares.enter("b", Cost.SEARCH))
        for lane, cost in zip(entered, (Cost.SEARCH, Cost.RENDER, Cost.FETCH)):
            assert lane is not None
            shares.leave("a", cost, lane)
        self.assertEqual(shares.lanes, 1)
        self.assertIsNotNone(shares.enter("a", Cost.SEARCH))


    def test_image_fetches_and_thumbnails_get_half_the_threads_up_to_a_browsers_connections(self) -> None:
        threads = (1, 2, 4, 8, 9, 12, 16, 64)
        for cost in (Cost.FETCH, Cost.RENDER):
            with self.subTest(cost=cost):
                self.assertEqual([running(cost, n) for n in threads], [2, 2, 2, 4, 4, 6, 6, 6])
        for cost in (Cost.SEARCH, Cost.LOOKUP):
            with self.subTest(cost=cost):
                self.assertEqual([running(cost, n) for n in threads], [2] * len(threads))


class RouteCostTests(unittest.TestCase):
    def test_the_costly_routes_declare_their_cost(self) -> None:
        from backend.web.app import served_routes

        costs = {(one.method, one.pattern): one.cost for one in served_routes().routes if one.cost is not None}
        self.assertEqual(costs, {
            ("GET", "/api/search"): Cost.SEARCH,
            ("GET", "/api/works/{work_id}/thumbnail"): Cost.RENDER,
            ("GET", "/api/remote-images"): Cost.FETCH,
            ("GET", "/api/persons/{person_id}/profile-image"): Cost.FETCH,
            ("POST", "/api/works/lookup"): Cost.LOOKUP,
        })


class ReportWindowTests(unittest.TestCase):
    def test_an_account_gets_limit_reports_per_window(self) -> None:
        now = [100.0]
        windows = ReportWindows(limit=2, seconds=60, clock=lambda: now[0])
        self.assertIsNone(windows.admit("u1"))
        self.assertIsNone(windows.admit("u1"))
        now[0] = 130.2
        self.assertEqual(windows.admit("u1"), 30)
        self.assertIsNone(windows.admit("u2"))
        now[0] = 160.0
        self.assertIsNone(windows.admit("u1"))


if __name__ == "__main__":
    unittest.main()
