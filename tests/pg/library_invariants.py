"""Semantic invariants of one Library, for cross-feature tests (#1461, #391).

A mixin for the sync test cases (``self.db``, ``self.ctx``, ``self.actor``,
``self.sql``). It separates two boundaries:

- **after a commit** (:meth:`assert_consistent` with ``settled=False``): the
  production consistency check finds nothing *confirmed*; a derived index
  may be behind while its job is queued, and every read names live entities
  only;
- **after the jobs ran** (``settled=True``): the check finds nothing at all,
  and the derived rows equal what a full ``derived.rebuild`` writes.
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Iterable
from typing import Any, Optional

from backend.domain.maintenance import consistency
from backend.domain.objects import jobs as object_jobs
from backend.domain.organization import folder_commands, playlist_commands, tag_commands
from backend.domain.research import index_commands, reindex
from backend.domain.annotations import marked_text
from backend.domain.search import rebuild, search_commands
from backend.domain.search import text as search_text
from backend.domain.works import work_commands
from backend.jobs import queue
from backend.jobs.handlers import REGISTRY
from backend.jobs.runner import HandlerRegistry, Outcome, run_job
from backend.storage.objects import LocalFilesystemStorage
from tests.pg.jobs_fixtures import LEASE

_ID = re.compile(r"(?<![A-Za-z0-9-])[A-Z]{1,3}-[0-9A-F]{32}(?![0-9A-Za-z])")
# updated_at records when a row was written, not what it derives from.
_DERIVED = {
    "work_search": "work_id, doc::text, title_norm, people_norm, details_norm, text_norm, phrases",
    "asset_text": "asset_id, content_sha256, extractor_version, status, truncated, page_count, text, doc::text, phrases",
    "annotation_search": "asset_id, annotation_id, source, words",
    "passage_search": "passage_id, source, words",
    "work_note_state": "work_id, content_hash",
    "concept_mentions": "work_id, concept_id, start_offset, end_offset",
    "argument_mentions": "work_id, argument_id, start_offset, end_offset",
    "note_links": "work_id, target_kind, target, start_offset, end_offset",
    "free_notes": "note_id, title_norm, text_norm, links",
}


# A Work without a note is current with no state row and with the row of an empty note.
_NOT_THE_EMPTY_NOTE = " WHERE content_hash <> encode(sha256(''::bytea), 'hex')"


class LibraryInvariants:
    db: Any
    ctx: Any
    actor: Any
    sql: Any
    storage: Any
    assertEqual: Any
    assertLessEqual: Any

    # -- jobs ----------------------------------------------------------------------

    def job_registry(self) -> HandlerRegistry:
        """The handlers a worker runs, storage-bound ones included."""
        registry = REGISTRY.copy()
        storage = LocalFilesystemStorage.for_config(self.storage)
        search_text.attach(registry, storage)
        marked_text.attach(registry, storage)
        rebuild.attach(registry, storage)
        maintenance = object_jobs.ObjectMaintenance(storage, self.storage.root)
        registry.register(object_jobs.CLEANUP_KIND, maintenance.cleanup)
        return registry

    def run_one_job(self) -> Optional[Outcome]:
        job = queue.claim(self.db, "test-worker", lease=LEASE)
        return None if job is None else run_job(self.db, job, registry=self.job_registry(), lease=LEASE)

    def run_jobs(self) -> list[Outcome]:
        """Claim and run every runnable job, in queue order."""
        outcomes = []
        while (outcome := self.run_one_job()) is not None:
            outcomes.append(outcome)
        return outcomes

    def queued_jobs(self) -> int:
        return int(self.sql("SELECT count(*) AS n FROM prks.jobs WHERE state IN ('queued', 'running')")[0]["n"])

    def reindex_is_queued(self, work_id: str) -> bool:
        return bool(self.sql(
            "SELECT 1 FROM prks.jobs WHERE library_id = %s AND state = 'queued' AND kind = %s"
            " AND payload->>'work_id' = %s", (self.actor.library_id, reindex.KIND, work_id)))

    # -- the production check --------------------------------------------------------

    def assert_consistent(self, where: Any, *, settled: bool) -> None:
        report = consistency.check(self.db, self.actor.library_id)
        self.assertEqual(report.confirmed, (), where)
        if settled:
            self.assertEqual(report.pending, (), where)

    # -- reads -----------------------------------------------------------------------

    def live_ids(self) -> set[str]:
        """The ids of the acting Library's rows; an instance-wide row has no ``library_id``."""
        tables = self.sql(
            "SELECT table_name FROM information_schema.columns WHERE table_schema = 'prks'"
            " GROUP BY table_name HAVING bool_or(column_name = 'id' AND data_type = 'text')"
            " AND bool_or(column_name = 'library_id')")
        union = " UNION ALL ".join(
            f"SELECT id FROM prks.{row['table_name']} WHERE library_id = %(library_id)s" for row in tables)
        return {row["id"] for row in self.sql(union, {"library_id": self.actor.library_id})}

    def read_answers(self, *, terms: Iterable[str] = (), folders: Iterable[str] = (),
                     playlists: Iterable[str] = ()) -> dict[str, Any]:
        """What the list, graph and search reads answer now, by read name.

        ``folders`` and ``playlists`` name the ones whose detail is read too.
        """
        db, ctx = self.db, self.ctx
        answers: dict[str, Any] = {
            "works.catalog": work_commands.catalog(db, ctx),
            "works.browse": work_commands.browse_catalog(db, ctx),
            "works.recent": work_commands.recent_browse(db, ctx),
            "works.recently_added": work_commands.recently_added_browse(db, ctx),
            "folders.catalog": folder_commands.catalog(db, ctx),
            "playlists.catalog": playlist_commands.catalog(db, ctx),
            "tags.usage": tag_commands.usage(db, ctx),
            "research.graph": index_commands.graph(db, ctx, include_people=True),
        }
        for folder_id in folders:
            answers[f"folders.detail:{folder_id}"] = folder_commands.detail(db, ctx, folder_id)
        for playlist_id in playlists:
            answers[f"playlists.detail:{playlist_id}"] = playlist_commands.detail(db, ctx, playlist_id)
        for term in terms:
            answers[f"search:{term}"] = search_commands.search(db, ctx, q=term)
        return answers

    def assert_reads_name_live_entities(self, where: Any, **reads: Iterable[str]) -> None:
        live = self.live_ids()
        for name, answer in self.read_answers(**reads).items():
            named = set(_ID.findall(repr(answer)))
            self.assertLessEqual(named, live, (where, name, sorted(named - live)))

    # -- derived rows ------------------------------------------------------------------

    def derived_rows(self) -> dict[str, Counter[str]]:
        rows: dict[str, Counter[str]] = {}
        for table, columns in _DERIVED.items():
            found = self.sql(f"SELECT md5(ROW({columns})::text) AS h FROM derived.{table}"  # noqa: S608
                             + _NOT_THE_EMPTY_NOTE * (table == "work_note_state"))
            rows[table] = Counter(row["h"] for row in found)
        return rows

    def assert_a_rebuild_changes_nothing(self, where: Any) -> None:
        """Differential: the rows the commands and jobs left equal a full rebuild's."""
        before = self.derived_rows()
        self.assertEqual(rebuild.request_rebuild(self.db, self.actor.library_id, rebuild.SCOPES),
                         rebuild.Requested.QUEUED, where)
        outcomes = self.run_jobs()
        self.assertEqual([outcome for outcome in outcomes if outcome is not Outcome.SUCCEEDED], [], where)
        after = self.derived_rows()
        changed = sorted(table for table in _DERIVED if before[table] != after[table])
        self.assertEqual(changed, [], where)
