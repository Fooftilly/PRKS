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
        for cost in (Cost.SEARCH, Cost.LOOKUP, Cost.PICTURE):
            with self.subTest(cost=cost):
                self.assertEqual([running(cost, n) for n in threads], [2] * len(threads))


class RouteCostTests(unittest.TestCase):
    def test_the_costly_routes_declare_their_cost(self) -> None:
        from backend.web.app import served_routes

        costs = {(one.method, one.pattern): one.cost for one in served_routes().routes if one.cost is not None}
        self.assertEqual(costs, {
            ("GET", "/api/search"): Cost.SEARCH,
            ("GET", "/api/highlights"): Cost.SEARCH,
            ("GET", "/api/search/notes"): Cost.SEARCH,
            ("GET", "/api/dictionaries/word"): Cost.SEARCH,
            ("POST", "/api/works/alike"): Cost.SEARCH,
            ("GET", "/api/notes"): Cost.SEARCH,
            ("GET", "/api/works/{work_id}/thumbnail"): Cost.RENDER,
            ("GET", "/api/works/{work_id}/page-labels"): Cost.RENDER,
            ("GET", "/api/assets/{asset_id}/picture"): Cost.RENDER,
            ("GET", "/api/assets/{asset_id}/picture/small"): Cost.RENDER,
            ("GET", "/api/assets/{asset_id}/picture/copy"): Cost.RENDER,
            ("GET", "/api/assets/{asset_id}/picture/{level}/{column}/{row}"): Cost.RENDER,
            ("GET", "/api/processing-items/{item_id}/thumbnail"): Cost.RENDER,
            ("POST", "/api/processing-items"): Cost.RENDER,
            ("POST", "/api/file-uploads/{upload_id}/finish"): Cost.RENDER,
            ("PUT", "/api/works/{work_id}/page-labels"): Cost.RENDER,
            ("POST", "/api/works/{work_id}/pdf"): Cost.RENDER,
            ("PUT", "/api/note-images/{picture_id}"): Cost.PICTURE,
            ("PUT", "/api/persons/{person_id}/portrait"): Cost.RENDER,
            ("GET", "/api/works/{work_id}/pdf-copy"): Cost.RENDER,
            ("POST", "/api/works/{work_id}/pdf/repair"): Cost.RENDER,
            ("GET", "/api/remote-images"): Cost.FETCH,
            ("GET", "/api/persons/{person_id}/profile-image"): Cost.FETCH,
            ("POST", "/api/works/lookup"): Cost.LOOKUP,
            ("POST", "/api/works/iiif-source"): Cost.LOOKUP,
            ("PUT", "/api/works/{work_id}/iiif-source"): Cost.LOOKUP,
            ("GET", "/api/works/{work_id}/iiif-search"): Cost.LOOKUP,
            ("GET", "/api/assets/{asset_id}/iiif-picture"): Cost.FETCH,
            ("GET", "/api/assets/{asset_id}/iiif-picture/small"): Cost.FETCH,
            ("GET", "/api/assets/{asset_id}/iiif-picture/{level}/{column}/{row}"): Cost.FETCH,
            ("PUT", "/api/assets/{asset_id}/iiif-picture/file"): Cost.PICTURE,
            ("POST", "/api/sources/describe"): Cost.LOOKUP,
            ("POST", "/api/processing-items/from-source"): Cost.LOOKUP,
            ("POST", "/api/works/video-details"): Cost.LOOKUP,
            ("POST", "/api/player-sites"): Cost.LOOKUP,
            ("POST", "/api/player-sites/check"): Cost.LOOKUP,
        })


# Calls that can start a restricted child, by file and calling function.
# A request that starts one holds its thread while it waits for a child slot.
_CHILD_CALLS = frozenset({
    "render_bounded", "transcode_bounded", "fetch_and_prepare", "annotation_names_bounded", "store_pdf", "linearize_pdf_to",
    "is_pdf_linearized", "read_native", "read_upload", "of_asset", "extract_pdf", "extract_pdf_bounded",
    "marked_texts_bounded",
    "repair_to", "make_tiles", "open_tiles", "cover_bounded", "read_facts", "extract_text",
})
_CHILD_MODULES = frozenset({"pdf_details", "pdf_facts", "pdf_page_labels", "pdf_thumbnail", "person_image", "pdf_text",
                            "pdf_linearize", "pdf_repair", "pdf_marked_text",
                            "picture_cache", "epub"})
REVIEWED_CHILD_CALLS = {
    # Requests whose route declares a cost (ROUTES_THAT_START_A_CHILD).
    ("backend/api/iiif.py", "keep"): "request",
    ("backend/api/persons.py", "_fetched"): "request",
    ("backend/api/persons.py", "prepare"): "request",
    ("backend/api/persons.py", "upload_portrait"): "request",
    ("backend/api/remote_images.py", "_prepare"): "request",
    ("backend/api/pictures.py", "_shown"): "request",
    ("backend/api/remote_images.py", "paste_image"): "request",
    ("backend/api/thumbnails.py", "_render"): "request",
    ("backend/api/thumbnails.py", "small_picture"): "request",
    ("backend/api/common.py", "picture_preview"): "request",
    ("backend/domain/annotations/annotation_commands.py", "_annotation_names"): "request",
    ("backend/domain/annotations/annotation_commands.py", "_page_labels"): "request",
    ("backend/domain/annotations/annotation_commands.py", "_store_pdf"): "request",
    ("backend/domain/annotations/annotation_commands.py", "repair_pdf"): "request",
    ("backend/domain/objects/ingest.py", "_linearized"): "request",
    ("backend/domain/page_labels/commands.py", "_native"): "request",
    ("backend/domain/processing/commands.py", "_keep"): "request",
    ("backend/domain/works/pdf_copy.py", "write_copy"): "request",
    # Label reads go through materialize._read, which remembers a failure, and
    # a success is stored with the Asset, so these start a child once per file.
    ("backend/domain/page_labels/materialize.py", "_read_object"): "remembered",
    ("backend/domain/page_labels/materialize.py", "read_native"): "remembered",
    ("backend/domain/passages/commands.py", "_with_current_labels"): "remembered",
    ("backend/domain/passages/commands.py", "create"): "remembered",
    ("backend/domain/passages/commands.py", "pages"): "remembered",
    ("backend/sync/handlers/passage.py", "_pages"): "remembered",
    # Background jobs.
    ("backend/domain/page_labels/materialize.py", "_labeled"): "job",
    ("backend/domain/page_labels/materialize.py", "_one_pass"): "job",
    ("backend/domain/processing/facts.py", "run"): "job",
    ("backend/domain/search/text.py", "extract_pdf"): "job",
    ("backend/domain/search/text.py", "extract_book"): "job",
    ("backend/domain/annotations/marked_text.py", "read_marks"): "job",
}
ROUTES_THAT_START_A_CHILD = (
    ("GET", "/api/works/{work_id}/thumbnail"),
    ("PUT", "/api/note-images/{picture_id}"),
    ("GET", "/api/processing-items/{item_id}/thumbnail"),
    ("GET", "/api/remote-images"),
    ("GET", "/api/persons/{person_id}/profile-image"),
    ("POST", "/api/sources/describe"),
    ("POST", "/api/works/video-details"),
    ("GET", "/api/works/{work_id}/page-labels"),
    ("PUT", "/api/works/{work_id}/page-labels"),
    ("POST", "/api/works/{work_id}/pdf"),
    ("PUT", "/api/persons/{person_id}/portrait"),
    ("GET", "/api/works/{work_id}/pdf-copy"),
    ("GET", "/api/assets/{asset_id}/picture"),
    ("GET", "/api/assets/{asset_id}/picture/small"),
    ("GET", "/api/assets/{asset_id}/picture/copy"),
    ("GET", "/api/assets/{asset_id}/picture/{level}/{column}/{row}"),
    ("PUT", "/api/assets/{asset_id}/iiif-picture/file"),
    ("POST", "/api/processing-items"),
    ("POST", "/api/file-uploads/{upload_id}/finish"),
)


def child_calls() -> set[tuple[str, str]]:
    """Every function outside the child modules that calls a function that can start a child."""
    import ast
    from pathlib import Path

    root = Path(__file__).resolve().parent.parent
    found: set[tuple[str, str]] = set()
    for path in sorted((root / "backend").rglob("*.py")):
        if path.stem in _CHILD_MODULES:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        aliases = {one.asname: one.name for node in ast.walk(tree)
                   if isinstance(node, ast.ImportFrom) and (node.module or "").rsplit(".", 1)[-1] in _CHILD_MODULES
                   for one in node.names if one.asname}
        for function in ast.walk(tree):
            if not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for call in ast.walk(function):
                if not isinstance(call, ast.Call):
                    continue
                target = call.func
                name = target.attr if isinstance(target, ast.Attribute) else aliases.get(getattr(target, "id", ""),
                                                                                         getattr(target, "id", ""))
                module = target.value.id if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) else ""
                if name in _CHILD_CALLS or (module in ("pdf_details", "pdf_facts", "pdf_page_labels") and name in ("read", "write")):
                    found.add((path.relative_to(root).as_posix(), function.name))
    return found


class RestrictedChildRouteTests(unittest.TestCase):
    def test_every_call_that_can_start_a_restricted_child_is_reviewed(self) -> None:
        # A new caller on a request path: give its route a cost and list it in ROUTES_THAT_START_A_CHILD.
        self.assertEqual(child_calls(), set(REVIEWED_CHILD_CALLS))

    def test_the_routes_that_start_a_restricted_child_declare_a_cost(self) -> None:
        from backend.web.app import served_routes

        costs = {(one.method, one.pattern): one.cost for one in served_routes().routes}
        for key in ROUTES_THAT_START_A_CHILD:
            with self.subTest(route=key):
                self.assertIsNotNone(costs[key])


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
