"""Planted PostgreSQL defects for ``mutation_testing.py run pg-planted`` (#1512).

mutmut and Stryker run without a database. Each defect here turns one check
that only a PostgreSQL test can see into a no-op: authorization, the Library
scope, Library isolation, the Asset lifecycle, backup, BibTeX export, the
effects one feature's command has on another feature's rows, and the
pending rule of the consistency check. A
defect names one file, the exact text to replace (it MUST occur once), the
replacement and the one test module that SHOULD fail on it (a ``tests.pg``
module, or the database-free module that owns the rule).

``high_risk`` defects run weekly; the manual dispatch runs all of them.
``equivalent`` records why no test can kill a defect: its survivor is
reported as explained, not as a gap. A Library-scoped Tag or Work id is a
global primary key, and each command looks it up with a Library-scoped
query first, so a later statement that drops its ``library_id`` predicate
can only meet a row of the caller's own Library. Row-level security makes
every dropped ``library_id`` predicate equivalent the same way; the
``iso-*`` defects of ``backend/db/library_isolation.py`` plant the failures
that would let one through.

Edit the text here when the code moves: a defect that no longer applies
fails the run.
"""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Defect:
    name: str
    path: str
    original: str
    replacement: str
    test: str
    high_risk: bool = False
    equivalent: str = ""


_AUTH = "backend/domain/identity/authorization.py"
_SCOPE = "backend/domain/identity/library_scope.py"
_TAGS = "backend/domain/organization/tags.py"
_FOLDERS = "backend/domain/organization/folders.py"
_WORKS = "backend/domain/works/commands.py"
_LIFE = "backend/domain/objects/lifecycle.py"
_BACKUP = "backend/domain/maintenance/backup.py"
_BIB = "backend/domain/works/bibtex_format.py"
_NOTES = "backend/domain/works/notes.py"
_METADATA = "backend/domain/works/metadata.py"
_PERSONS = "backend/domain/people/persons.py"
_ROLES = "backend/domain/people/roles.py"
_PLAYLISTS = "backend/domain/organization/playlists.py"
_DELETE_CONTRACT = "tests.pg.test_work_delete_contract"
_INTERACTIONS = "tests.pg.test_work_interactions"
_REPLACE_CONTRACT = "tests.pg.test_work_pdf_replace_contract"
_REPLACE = "backend/domain/objects/replace.py"
_RESTORE_CONTRACT = "tests.pg.test_restore_equivalence_contract"
_RESTORE = "backend/domain/maintenance/restore.py"
_QUEUE = "backend/jobs/queue.py"
_QUEUE_TESTS = "tests.pg.test_jobs_queue"
_CONSISTENCY = "backend/domain/maintenance/consistency.py"
_CONSISTENCY_TESTS = "tests.pg.test_library_consistency"
_NEVER = "if False:"
_GLOBAL_KEY = "equivalent: the global primary key is first locked by a Library-scoped query"
_RLS = "equivalent: row-level security keeps the statement in the caller's Library (§9.4)"
_ISOLATION = "backend/db/library_isolation.py"

DEFECTS: tuple[Defect, ...] = (
    # -- authorization ---------------------------------------------------------
    Defect("auth-session-revoked", _AUTH, "   AND s.revoked_at IS NULL\n", "",
           "tests.pg.test_authorization", high_risk=True),
    Defect("auth-user-disabled", _AUTH, "   AND u.disabled_at IS NULL\n", "",
           "tests.pg.test_authorization", high_risk=True),
    Defect("auth-session-other-library", _AUTH, "   AND s.library_id = %(library_id)s\n", "",
           "tests.pg.test_authorization", high_risk=True, equivalent=f"{_RLS} (the session row)"),
    Defect("auth-worker-any-lease", _AUTH, "   AND lease_id = %(lease_id)s\n", "",
           "tests.pg.test_authorization", high_risk=True),
    Defect("auth-worker-not-running", _AUTH, "   AND state = 'running'\n", "",
           "tests.pg.test_authorization",
           equivalent="equivalent: the jobs_lease constraint lets only a running job hold a lease"),
    Defect("auth-worker-any-library", _AUTH,
           "   AND library_id IS NOT DISTINCT FROM %(library_id)s\n", "",
           "tests.pg.test_authorization", high_risk=True),
    Defect("auth-foreign-device", _AUTH,
           "        if device is None:\n            raise AccessRefused(Refusal.FORBIDDEN)",
           f"        {_NEVER}\n            raise AccessRefused(Refusal.FORBIDDEN)",
           "tests.pg.test_authorization"),
    Defect("auth-reader-edits", _AUTH,
           '"reader": frozenset({Capability.READ_LIBRARY, Capability.KEEP_OWN_STATE}),',
           '"reader": frozenset({Capability.READ_LIBRARY, Capability.KEEP_OWN_STATE, Capability.EDIT_LIBRARY}),',
           "tests.pg.test_authorization", high_risk=True),
    Defect("auth-editor-administers", _AUTH,
           '"editor": frozenset({Capability.READ_LIBRARY, Capability.KEEP_OWN_STATE, Capability.EDIT_LIBRARY}),',
           '"editor": LIBRARY_CAPABILITIES,',
           "tests.pg.test_authorization"),
    Defect("auth-worker-instance-capabilities", _AUTH,
           "return WORKER_CAPABILITIES if ctx.library_id is not None else frozenset()",
           "return WORKER_CAPABILITIES",
           "tests.pg.test_authorization"),
    # -- Library scope ---------------------------------------------------------
    Defect("scope-stale-epoch", _SCOPE,
           "        if epoch != acted_on:\n",
           f"        {_NEVER}\n",
           "tests.pg.test_library_scope", high_risk=True),
    Defect("scope-maintenance-flag", _SCOPE,
           "        if in_maintenance:\n",
           f"        {_NEVER}\n",
           "tests.pg.test_library_scope"),
    Defect("scope-maintenance-lock", _SCOPE,
           "        if not locked:\n",
           f"        {_NEVER}\n",
           "tests.pg.test_library_scope", high_risk=True),
    Defect("scope-caller-library-id", _SCOPE,
           '        if params is not None and "library_id" in params:\n',
           f"        {_NEVER}\n",
           "tests.pg.test_library_scope"),
    Defect("scope-used-after-close", _SCOPE,
           "        if not self._lifetime.open:\n",
           f"        {_NEVER}\n",
           "tests.pg.test_identity_hardening"),
    # -- Library isolation -----------------------------------------------------
    Defect("iso-tag-share-foreign", _TAGS,
           "SELECT id FROM prks.tags WHERE library_id = %(library_id)s AND id = %(tag_id)s FOR SHARE\n",
           "SELECT id FROM prks.tags WHERE %(library_id)s::text IS NOT NULL AND id = %(tag_id)s FOR SHARE\n",
           "tests.pg.test_tags_sync", high_risk=True, equivalent=_RLS),
    Defect("iso-work-opened-lock-foreign", _WORKS,
           "FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s\nFOR NO KEY UPDATE\n",
           "FROM prks.works WHERE %(library_id)s::text IS NOT NULL AND id = %(work_id)s\nFOR NO KEY UPDATE\n",
           "tests.pg.test_works_mutations", equivalent=_RLS),
    Defect("iso-set-opened-foreign", _WORKS,
           "UPDATE prks.works SET last_opened_at = %(moment)s\nWHERE library_id = %(library_id)s AND id = %(work_id)s\n",
           "UPDATE prks.works SET last_opened_at = %(moment)s\n"
           "WHERE %(library_id)s::text IS NOT NULL AND id = %(work_id)s\n",
           "tests.pg.test_works_mutations",
           equivalent=f"{_GLOBAL_KEY} (_LOCK_OPENED)"),
    Defect("iso-folder-row-foreign", _FOLDERS,
           "FROM prks.folders f WHERE f.library_id = %(library_id)s AND f.id = %(folder_id)s\"",
           "FROM prks.folders f WHERE %(library_id)s::text IS NOT NULL AND f.id = %(folder_id)s\"",
           "tests.pg.test_folders", high_risk=True, equivalent=_RLS),
    Defect("iso-folder-exists-foreign", _FOLDERS,
           '"SELECT 1 FROM prks.folders WHERE library_id = %(library_id)s AND id = %(folder_id)s"',
           '"SELECT 1 FROM prks.folders WHERE %(library_id)s::text IS NOT NULL AND id = %(folder_id)s"',
           "tests.pg.test_folders", equivalent=_RLS),
    Defect("iso-library-entered-as-instance", _ISOLATION,
           "_LIBRARY_SQL = \"SELECT set_config('prks.library_id', %s, true)\"",
           "_LIBRARY_SQL = \"SELECT set_config('prks.scope', 'instance', true), %s\"",
           "tests.pg.test_library_isolation", high_risk=True),
    Defect("iso-instance-scope-kept", _ISOLATION,
           "            tx.execute(_LEAVE_SQL, (before,))\n", "            pass\n",
           "tests.pg.test_library_isolation"),
    Defect("iso-privileged-role-accepted", _ISOLATION,
           "    if privileged:\n", f"    {_NEVER}\n",
           "tests.pg.test_migrate", high_risk=True),
    # -- Asset lifecycle -------------------------------------------------------
    Defect("life-held-claim-settled", _LIFE,
           "    if claim[\"hold\"]:\n        return Settled.HELD\n", "",
           "tests.pg.test_objects_lifecycle", high_risk=True),
    Defect("life-referenced-deleted", _LIFE,
           "    if referenced:\n        tx.execute(_FORGET_CLAIM, params)\n",
           f"    {_NEVER}\n        tx.execute(_FORGET_CLAIM, params)\n",
           "tests.pg.test_objects_lifecycle", high_risk=True),
    Defect("life-unknown-namespace-deleted", _LIFE,
           "    if referenced is None:\n        tx.execute(_NOTE_ATTEMPT, params)\n        return Settled.UNKNOWN\n",
           "",
           "tests.pg.test_objects_lifecycle", high_risk=True),
    Defect("life-backup-lock-ignored", _LIFE,
           "        if locked is None or not locked[\"locked\"]:\n",
           f"        {_NEVER}\n",
           "tests.pg.test_objects_lifecycle"),
    Defect("life-staged-reference-ignored", _LIFE,
           "    if staged is not None and staged[\"referenced\"]:\n        return True\n", "",
           "tests.pg.test_objects_lifecycle"),
    Defect("life-adopt-held-elsewhere", _LIFE,
           "    if row is not None and row[\"held\"]:\n        raise ObjectMissing()\n", "",
           "tests.pg.test_objects_lifecycle", high_risk=True),
    Defect("life-release-still-named", _LIFE,
           "    if named_here is not None and scope.execute(named_here, {\"name\": key.name}).fetchone() is not None:\n"
           "        return False\n", "",
           "tests.pg.test_objects_lifecycle"),
    # -- backup ----------------------------------------------------------------
    Defect("backup-any-library-rows", _BACKUP,
           'sql.SQL("SELECT {} FROM {} WHERE library_id = {} ORDER BY {}")',
           'sql.SQL("SELECT {} FROM {} WHERE {} IS NOT NULL ORDER BY {}")',
           "tests.pg.test_backup_export", high_risk=True, equivalent=_RLS),
    Defect("backup-under-maintenance", _BACKUP,
           "        if row[0] is not None:\n            raise BackupFailed(\"MAINTENANCE\"",
           f"        {_NEVER}\n            raise BackupFailed(\"MAINTENANCE\"",
           "tests.pg.test_backup_export"),
    Defect("backup-object-changed-ignored", _BACKUP,
           "            if (ref.size is not None and size != ref.size) or (ref.sha256 is not None and sha256 != ref.sha256):\n",
           f"            {_NEVER}\n",
           "tests.pg.test_backup_export"),
    # -- cross-feature effects of a Work delete (#1461) --------------------------
    Defect("delete-search-row-kept", _WORKS,
           "    search_refresh.drop_work(scope, work_id)\n", "",
           _DELETE_CONTRACT, high_risk=True),
    Defect("delete-asset-text-kept", _WORKS,
           "    search_text.drop_assets(scope, asset_ids)\n", "",
           _DELETE_CONTRACT),
    Defect("delete-reindex-not-queued", _WORKS,
           "    reindex.enqueue(scope, work_id)\n", "",
           _DELETE_CONTRACT, high_risk=True),
    # -- the side-effect contract of a PDF replacement ---------------------------
    Defect("replace-old-text-kept", _REPLACE,
           "    search_text.content_changed(scope, asset_id, written.working.sha256)\n", "",
           _REPLACE_CONTRACT, high_risk=True),
    Defect("replace-old-bytes-not-claimed", _REPLACE,
           "if lifecycle.release(scope, StorageKey(NAMESPACE_ASSET_OBJECTS, name)))", "if False)",
           _REPLACE_CONTRACT),
    Defect("replace-annotations-seen-as-embedded", _REPLACE,
           'materialized = 0 if annotated is not None and annotated["present"] else canonical',
           "materialized = canonical",
           _REPLACE_CONTRACT, high_risk=True),
    Defect("replace-set-revision-kept", _REPLACE,
           "canonical = annotation_store.bump_set(scope, target)",
           "canonical = target.canonical",
           _REPLACE_CONTRACT),
    Defect("replace-refused-one-key-claimed", _REPLACE,
           "    for key in _keys(written):\n        lifecycle.release(scope, key)\n",
           "    for key in _keys(written)[:1]:\n        lifecycle.release(scope, key)\n",
           _REPLACE_CONTRACT),
    Defect("replace-refused-bytes-not-claimed", _REPLACE,
           "    for key in _keys(written):\n        lifecycle.release(scope, key)\n", "",
           _REPLACE_CONTRACT),
    # -- a restored Library equals the one backed up (#1461, #651) ------------------
    Defect("restore-derived-rows-kept", _RESTORE,
           "    for table in sorted(tables.BACKUP_DERIVED_TABLES):\n"
           '        conn.execute(sql.SQL("DELETE FROM {} WHERE library_id = {}").format(\n'
           "            sql.Identifier(*tables.split_name(table)), lib))\n", "",
           _RESTORE_CONTRACT, high_risk=True),
    Defect("restore-any-library-derived", _RESTORE,
           '        conn.execute(sql.SQL("DELETE FROM {} WHERE library_id = {}").format(\n'
           "            sql.Identifier(*tables.split_name(table)), lib))\n",
           '        conn.execute(sql.SQL("DELETE FROM {} WHERE {} IS NOT NULL").format(\n'
           "            sql.Identifier(*tables.split_name(table)), lib))\n",
           _RESTORE_CONTRACT, high_risk=True),
    Defect("restore-rebuild-not-queued", _RESTORE,
           "        rebuild.enqueue_for_host(tx, library_id, epoch, actor=actor)\n", "",
           _RESTORE_CONTRACT, high_risk=True),
    Defect("restore-jobs-cancelled-everywhere", _RESTORE,
           " WHERE library_id = %(library_id)s AND state IN ('queued', 'running')\n",
           " WHERE library_id <> %(library_id)s || '-' AND state IN ('queued', 'running')\n",
           _RESTORE_CONTRACT),
    Defect("restore-old-objects-not-held", _RESTORE,
           "    held = _hold_replaced(conn, library_id)\n", "    held = 0\n",
           _RESTORE_CONTRACT),
    Defect("delete-playlist-order-kept", _PLAYLISTS,
           "    scope.execute(_REMOVE_ITEM_SQL, {\"work_id\": work_id})\n"
           "    revisions.advance(scope, ORDER_SCOPE_TYPE, current)\n",
           "    scope.execute(_REMOVE_ITEM_SQL, {\"work_id\": work_id})\n",
           _DELETE_CONTRACT),
    # -- derived rows that follow another feature's command (#391) ----------------
    Defect("note-reindex-not-queued", _NOTES,
           "        reindex.enqueue(scope, work_id)\n", "",
           _INTERACTIONS, high_risk=True),
    Defect("note-search-not-refreshed", _NOTES,
           "        search_refresh.refresh_work_search(scope, [work_id])\n", "        pass\n",
           _INTERACTIONS),
    Defect("title-search-not-refreshed", _METADATA,
           "        if column in SEARCHED_WORK_COLUMNS:\n"
           "            search_refresh.refresh_work_search(scope, [row[\"id\"]])\n",
           "        if column in SEARCHED_WORK_COLUMNS:\n            pass\n",
           _INTERACTIONS),
    Defect("detail-search-not-refreshed", _METADATA,
           "        if column in SEARCHED_MANIFESTATION_COLUMNS:\n"
           "            search_refresh.refresh_work_search(scope, [row[\"id\"]])\n",
           "        if column in SEARCHED_MANIFESTATION_COLUMNS:\n            pass\n",
           "tests.pg.test_search_fields"),
    Defect("person-rename-search-not-refreshed", _PERSONS,
           "        search_refresh.refresh_person_works(scope, person_id)\n", "        pass\n",
           _INTERACTIONS, high_risk=True),
    Defect("credit-search-not-refreshed", _ROLES,
           "    search_refresh.refresh_work_search(scope, [role.work_id])\n", "",
           _INTERACTIONS),
    # -- the job row: its lease, claim count and end time agree with its state --
    Defect("job-succeeded-keeps-lease", _QUEUE,
           "   SET state = 'succeeded', finished_at = now(), lease_id = NULL, locked_by = NULL,\n",
           "   SET state = 'succeeded', finished_at = now(), locked_by = NULL,\n",
           _QUEUE_TESTS, high_risk=True),
    Defect("job-retry-keeps-end-time", _QUEUE,
           "       finished_at = CASE WHEN cur.stale OR cur.exhausted OR cur.twin THEN now() ELSE NULL END,\n"
           "       last_error = %(error)s,\n",
           "       finished_at = now(),\n       last_error = %(error)s,\n",
           _QUEUE_TESTS),
    Defect("job-reaped-without-end-time", _QUEUE,
           "       finished_at = now(), lease_id = NULL, locked_by = NULL, locked_until = NULL\n",
           "       lease_id = NULL, locked_by = NULL, locked_until = NULL\n",
           _QUEUE_TESTS),
    Defect("job-release-below-zero-claims", _QUEUE,
           "ELSE GREATEST(j.attempts - 1, 0) END", "ELSE j.attempts - 2 END",
           _QUEUE_TESTS),
    Defect("restore-cancel-keeps-lease", _RESTORE,
           "UPDATE prks.jobs SET state = 'cancelled', lease_id = NULL, locked_by = NULL, locked_until = NULL,\n",
           "UPDATE prks.jobs SET state = 'cancelled',\n",
           "tests.pg.test_restore_commit", high_risk=True),
    # -- the consistency check: a job that corrects nothing makes nothing pending --
    Defect("consistency-spent-job-pending", _QUEUE,
           "((j.state = 'queued' AND j.attempts < j.max_attempts)", "((j.state = 'queued')",
           _CONSISTENCY_TESTS),
    Defect("consistency-expired-attempt-pending", _QUEUE,
           "(j.locked_until >= now() OR j.attempts < j.max_attempts)", "(true)",
           _CONSISTENCY_TESTS),
    Defect("consistency-ended-scope-pending", _CONSISTENCY,
           '''kept: LiteralString = "NOT " + _DONE + " ? '" + scope + "'"''', 'kept: LiteralString = "true"',
           _CONSISTENCY_TESTS),
    Defect("consistency-passed-cursor-pending", _CONSISTENCY,
           """walked: LiteralString = "j.payload->>'cursor' IS NULL OR " + entity""",
           """walked: LiteralString = "true OR " + entity""",
           _CONSISTENCY_TESTS),
    Defect("consistency-unindexed-mentions-missed", _CONSISTENCY,
           ' OR (s.work_id IS NULL AND """ + _MENTIONED + """)', "",
           _CONSISTENCY_TESTS),
    # -- reads: an operation's effect is visible ----------------------------------
    Defect("read-folder-detail-no-works", "backend/domain/organization/folder_commands.py",
           "for core in queries.works_in_folder(scope, folder_id)]", "for core in ()]",
           _INTERACTIONS),
    Defect("read-playlist-detail-no-items", "backend/domain/organization/playlist_commands.py",
           "for core in queries.works_in_playlist(scope, playlist_id)]", "for core in ()]",
           _INTERACTIONS),
    Defect("read-recent-empty", "backend/domain/works/work_commands.py",
           "cores = library_query(db, ctx, lambda scope: queries.works_by_opened(scope, limit))",
           "cores = []",
           _INTERACTIONS),
    Defect("consistency-live-refold-run-pending", _CONSISTENCY,
           """(j.state = 'queued' OR j.locked_until < now()) AND j.payload""", "j.payload",
           _CONSISTENCY_TESTS),
    Defect("consistency-ended-repair-step-pending", _CONSISTENCY,
           '''j.kind = %(repair)s AND NOT " + _DONE + " ? '" + step + "')"''', 'j.kind = %(repair)s)"',
           _CONSISTENCY_TESTS),
    Defect("repair-missing-step-not-stored", "backend/domain/search/rebuild.py",
           'end(scope, "missing")', "pass",
           _CONSISTENCY_TESTS),
    Defect("consistency-refold-reset-missed", _CONSISTENCY,
           """' AND (" + _STARTS_AGAIN_REFOLDING + " OR (" + kept + ")))")""", """' AND (" + kept + "))")""",
           _CONSISTENCY_TESTS),
    # -- BibTeX export -----------------------------------------------------------
    Defect("bib-verbatim-space", _BIB,
           '_VERBATIM_UNSAFE_RE = re.compile(r"[{}\\\\\\s]")',
           '_VERBATIM_UNSAFE_RE = re.compile(r"[{}\\\\]")',
           # The database-free BibTeX tests of #1511 own this rule; the PostgreSQL export test does not kill it.
           "tests.test_bibtex_format"),
)
