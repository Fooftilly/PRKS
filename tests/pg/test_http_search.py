"""``/api/search`` served from PostgreSQL (L-S-1 #637; the route seam PG-C1 #640 binds).

``backend/api/search.py`` searches the bound ``db``'s database through
``backend/domain/search/search_commands.py`` (PG-C3 #642), as does the PDF
text rebuild route. These tests bind :class:`~backend.library.PostgresLibrary`
there, sign in over HTTP, and check the route's modes: keyword
search with author and publisher filters, the Tag filter, any mode with the
PDF text hits appended (and filtered), and the PDF text rebuild route, which
queues a ``text`` rebuild instead of extracting in the request. A Saved
View is a stored search the client runs through this same route.
"""

from __future__ import annotations

import os
from typing import Any

from backend.domain.identity import sessions
from backend.domain.identity.request_context import RequestContext
from backend.domain.search import rebuild
from backend.domain.search import text as search_text
from backend.jobs import queue
from backend.jobs.handlers import REGISTRY
from backend.jobs.runner import Outcome, run_job
from backend.library import PostgresLibrary
from tests import acting_context as facade_context
from backend.storage.objects import LocalFilesystemStorage
from tests.narrowing import require
from tests.pg.harness import fixture_rows
from tests.pg.http_fixtures import HttpAuthTestCase
from tests.pg.jobs_fixtures import LEASE
from tests.pg.test_search_text import pdf_bytes
from backend.domain.organization import tag_commands
from tests.acting_context import current_context
from tests import works_fixtures


class SearchHttpTests(HttpAuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        module = self.app
        previous = module.library
        self.addCleanup(self._restore, previous)
        self.storage = module.storage
        self.facade = PostgresLibrary(self.db, storage=self.storage)
        module.library = self.facade
        self.serve()
        self.cookies = self.session_cookie()

    def _restore(self, previous: Any) -> None:
        self.app.library = previous

    def acting(self) -> Any:
        valid = sessions.resolve_session(self.db, self.cookies["prks_session"])
        assert valid is not None
        return facade_context.acting_as(RequestContext.for_session(valid, epoch=self.library_epoch()))

    def pdf_work(self, title: str, text: str, name: str, **fields: Any) -> str:
        assert self.storage is not None
        with open(os.path.join(self.storage.pdfs_dir, name), "wb") as handle:
            handle.write(pdf_bytes(text))
        with self.acting():
            return works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, title,
                                          file_path=f"/api/pdfs/{name}", **fields)

    def run_jobs(self) -> list[Outcome]:
        registry = REGISTRY.copy()
        search_text.attach(registry, LocalFilesystemStorage.for_config(require(self.storage)))
        outcomes = []
        while (job := queue.claim(self.db, "test-worker", lease=LEASE)) is not None:
            outcomes.append(run_job(self.db, job, registry=registry, lease=LEASE))
        return outcomes

    def search(self, **params: str) -> list[str]:
        query = "&".join(f"{key}={value}" for key, value in params.items())
        res = self.call("GET", f"/api/search?{query}", cookies=self.cookies)
        self.assertEqual(res.status, 200, (res.raw, self.logs.getvalue()[-3000:]))
        return [row["title"] for row in res.body]

    def test_a_query_past_a_limit_is_400_in_every_mode(self) -> None:
        with self.acting():
            works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, ",".join("a" * 50))
        too_long, too_complex = "QUERY_TOO_LONG", "QUERY_TOO_COMPLEX"
        for query, code in (("a" * 501, too_long), (",".join("a" * 15_000), too_long),
                            ("+".join("a" * 101), too_complex), (",".join("a" * 51), too_complex)):
            for others in ("", "&any=1", "&author=nobody", "&any=1&author=nobody"):
                with self.subTest(code=code, size=len(query), others=others):
                    res = self.call("GET", f"/api/search?q={query}{others}", cookies=self.cookies)
                    self.assertEqual((res.status, res.body["code"]), (400, code), res.raw[:300])
        # Any mode searches the author as keywords when there is no q.
        res = self.call("GET", "/api/search?any=1&author=" + ",".join("a" * 15_000), cookies=self.cookies)
        self.assertEqual((res.status, res.body["code"]), (400, too_long))

    def test_a_query_at_every_limit_is_answered(self) -> None:
        for query in ("a" * 500, "+".join("a" * 100), ",".join("a" * 50), "+" * 20 + "a" * 500):
            for others in ("", "&any=1"):
                with self.subTest(size=len(query), others=others):
                    res = self.call("GET", f"/api/search?q={query}{others}", cookies=self.cookies)
                    self.assertEqual((res.status, res.body), (200, []), res.raw[:300])

    def test_keyword_search_and_its_filters(self) -> None:
        with self.acting():
            works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "Quantum notes", author_text="Ann", publisher="Press")
            works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "Quantum drafts", author_text="Bob", publisher="Press")
        self.assertEqual(sorted(self.search(q="quant")), ["Quantum drafts", "Quantum notes"])
        self.assertEqual(self.search(q="quant", author="ann"), ["Quantum notes"])
        self.assertEqual(sorted(self.search(publisher="press")), ["Quantum drafts", "Quantum notes"])
        self.assertEqual(self.search(q="nothing"), [])

    def test_the_tag_filter_with_an_author_filter(self) -> None:
        with self.acting():
            tag = tag_commands.create(self.facade.database, current_context(), "Physics")
            tag_commands.add_alias(self.facade.database, current_context(), tag["id"], "phys")
            kept = works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "Tagged by Ann", author_text="Ann")
            other = works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "Tagged by Bob", author_text="Bob")
            works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "Untagged", author_text="Ann")
            for work in (kept, other):
                tag_commands.tag_work(self.facade.database, current_context(), work, tag["id"])
        self.assertEqual(self.search(tag="phys"), ["Tagged by Bob", "Tagged by Ann"])  # newest first
        self.assertEqual(self.search(tag="Physics", author="ann"), ["Tagged by Ann"])
        self.assertEqual(self.search(tag="unknown"), [])

    def test_any_mode_appends_pdf_text_hits_that_pass_the_filters(self) -> None:
        with self.acting():
            works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "Zebra in the title")
        self.pdf_work("Body only", "a zebra hides in the body", "a.pdf", author_text="Ann")
        self.pdf_work("Other author", "another zebra in the body", "b.pdf", author_text="Bob")
        self.assertEqual(self.search(q="zebra", any="1"), ["Zebra in the title"])  # not extracted yet
        self.run_jobs()
        found = self.search(q="zebra", any="1")
        self.assertEqual(found[0], "Zebra in the title")
        self.assertEqual(sorted(found[1:]), ["Body only", "Other author"])
        # As on SQLite, the author filter applies to the PDF text hits only in any mode.
        self.assertEqual(self.search(q="zebra", any="1", author="ann"), ["Zebra in the title", "Body only"])
        self.assertEqual(self.search(q="zebra"), ["Zebra in the title"])  # PDF text is any mode only

    def test_a_search_reads_one_snapshot(self) -> None:
        """Every mode's matches, filters and PDF text hits come from one read transaction."""
        from unittest import mock

        from backend.domain.search import search_commands

        with self.acting():
            works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "Zebra in the title", author_text="Ann", publisher="Press")
        self.pdf_work("Body only", "a zebra hides in the body", "a.pdf", author_text="Ann", publisher="Press")
        self.run_jobs()
        for params in ({"q": "zebra", "any": "1", "author": "ann", "publisher": "press"},
                       {"q": "zebra", "author": "ann", "publisher": "press"},
                       {"tag": "none", "author": "ann"}):
            with self.subTest(params=params), mock.patch.object(
                    search_commands, "library_query", wraps=search_commands.library_query) as read:
                self.search(**params)
            self.assertEqual(read.call_count, 1)

    def test_a_rebuild_queued_by_a_signed_in_request_runs_for_that_account(self) -> None:
        from unittest import mock

        from backend.runtime import security_events
        from backend.runtime.security_events import Event

        self.pdf_work("Rebuilt", "attributed text", "attributed.pdf")
        self.run_jobs()
        valid = sessions.resolve_session(self.db, self.cookies["prks_session"])
        assert valid is not None
        res = self.call("POST", "/api/works/reindex-pdf-text", body={}, cookies=self.cookies,
                        epoch=self.library_epoch())
        self.assertEqual((res.status, res.body["queued"]), (200, True), res.raw)
        rows = fixture_rows(self.db, "SELECT created_by FROM prks.jobs WHERE kind = %s", (rebuild.KIND,))
        self.assertEqual([row["created_by"] for row in rows], [valid.user_id])
        registry = REGISTRY.copy()
        rebuild.attach(registry, LocalFilesystemStorage.for_config(require(self.storage)))
        job = queue.claim(self.db, "test-worker", lease=LEASE)
        assert job is not None
        self.assertEqual((job.kind, job.created_by), (rebuild.KIND, valid.user_id))
        with mock.patch.object(security_events, "record") as record:
            self.assertEqual(run_job(self.db, job, registry=registry, lease=LEASE), Outcome.SUCCEEDED)
        grants = [(call.kwargs["reason"], call.kwargs["actor"], call.kwargs["library"])
                  for call in record.call_args_list if call.args[0] is Event.ACCESS_GRANTED]
        self.assertEqual(grants, [("edit_library", valid.user_id, valid.library_id)])

    def test_the_pdf_text_rebuild_route_queues_a_text_rebuild(self) -> None:
        res = self.call("POST", "/api/works/reindex-pdf-text", body={"force": True}, cookies=self.cookies,
                        epoch=self.library_epoch())
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual((res.body["status"], res.body["queued"], res.body["processed"]), ("ok", True, 0))
        again = self.call("POST", "/api/works/reindex-pdf-text", body={}, cookies=self.cookies,
                          epoch=self.library_epoch())
        self.assertEqual(again.body["queued"], False)
        rows = fixture_rows(self.db, "SELECT payload FROM prks.jobs WHERE kind = %s", (rebuild.KIND,))
        self.assertEqual([row["payload"] for row in rows], [{"scopes": ["text"]}])
