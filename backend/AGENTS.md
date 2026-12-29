# PRKS backend agent instructions

These rules apply to backend work on top of the root `AGENTS.md`.

## Code Review Rules

- Trace changed writes from HTTP, durable sync, jobs and maintenance to the
  owning domain command. Flag duplicate mutation rules or bypassed owners
  that break validation, revisions, transaction boundaries, durable outcomes
  or derived-state updates. A retry or lost response must not repeat a
  committed effect; a refusal must not leave a partial canonical write.
- Check lock order, competing mutations, restore epochs and job recovery
  wherever the change affects them. Verify Library scope and its negative
  coverage under the isolation rules below; review logs and metrics against
  the metadata-only contract, including error paths.
- For managed files, PDF annotations and page labels, check the complete
  database/file lifecycle against the Storage, Backup and restore, PDF and
  cleanup sections below. Flag loss of an original that must be preserved,
  publication of mismatched metadata and bytes, or removal of still-needed
  bytes. Check interrupted writes, cleanup and rebuildable derived state.
- For schema and API changes, check the current database and wire-contract
  rules, including all affected producers and consumers. Do not require
  prerelease compatibility merely for its own sake.

## Layout

- `backend/server.py` binds the storage root and Library into a `backend.web.app.App` and starts/stops the server. Top-level `backend/` holds only packages plus `server.py` and `library.py`.
- `backend/web/` is the HTTP layer (`docs/http-server.md`).
- `backend/api/<family>.py` is one HTTP controller per route family, declaring its `ROUTES` (`backend/api/__init__.py` collects them). Handlers are `(Request) -> Response`; they call the family's commands (`backend/domain/<family>/commands.py` or a family-specific `*_commands.py`) with `*req.actor` (the Library's database and the admitted context), and import those commands inside the handler (the served app loads no PostgreSQL module at import time; `tests/test_e2e_policy.py`).
- `backend/api_contract/`: typed request/response DTOs, the route contract types (`operation.py`) and the one OpenAPI document built from the route table (`openapi.py`; checked in as `docs/api/openapi.json` by `scripts/write_openapi.py`). A route declares its `contract` on its `ROUTES` row.
- `backend/library.py`: `PostgresLibrary`, the handle the adapter holds as `db` (`database` and `storage` only), and `NotPortedError` (answered 501, never a fallback).
- `backend/domain/`: the PostgreSQL domain packages. Package docstrings are short overviews, not the full rules: for invariants and lock order read this file, the cited design sections and the implementation module docstrings before changing a package. Shared rules (`*/rules.py`, `managed_pdf_names.py`, `etags.py`, `pdf_text.py`, `derived_caches.py`) are imported, never re-implemented.
- `backend/domain/identity/`: sign-in, sessions, `RequestContext`, `authorize()` and `library_command`/`library_query`. These enforce actor, capability and epoch, not row scope: callers own their `library_id` predicates and add a cross-Library negative test per command or query. Operator notes: `docs/admin-bootstrap.md`, `docs/login-security.md`.
- `backend/db/`: pool, `command()`/`query()`, SQLSTATE mapping, and the schema runner ("Database schema changes" below).
- `backend/sync/`: the durable-operation ledger (`protocol.py`) and per-family handlers; the shared envelope and operation registry are `envelope.py`; each family's payload rules live with its domain in `backend/domain/<area>/*_rules.py` (`backend/domain/annotations/rules.py` for PDF annotations).
- `backend/jobs/`: the PostgreSQL job queue, runner, worker and embedded worker (`docs/job-worker.md`).
- `backend/storage/`: root selection (`resolver.py` only), root marker and leases (`root_binding.py`, `root_marker.py`), and `objects.py` (`StorageBackend`). Design: `docs/storage-architecture.md`.
- `backend/pdf/`: managed PDF bytes, text and labels. `backend/runtime/dependency_check.py` is the runtime dependency check; the repository gate is `scripts/dependency_gate.py`.
- `backend/domain/text_identity.py`: the name identity key, twin of SQL `prks.identity_key` (shared vectors in `tests/fixtures/text_identity_vectors.json`).

New substantial behavior, in order of preference:

1. Extend the focused module that already owns it.
2. Otherwise add a focused domain module.
3. Put workflows that coordinate several concerns (database, files, PDF, indexing) in the package that owns the files they write (for managed PDF bytes, `backend/pdf/`).
4. Put a cohesive HTTP route family in `backend/api/<family>.py`. No `routes/` package, extra layers or frameworks ahead of real need.

### HTTP adapter decomposition

PRKS serves through Uvicorn with its own plain ASGI adapter (`backend/web/asgi.py`, `docs/http-server.md`); controllers and domain code stay synchronous on a bounded thread pool, and no web framework is added. `backend/web/dispatch.py` keeps host/origin validation, body size limits and JSON body parsing, admission, error mapping and the common headers; `backend/web/http.py` keeps response encoding/ETags; every route is a row in a family's `ROUTES`, with no path dispatch elsewhere. Controllers parse request shape, call domain code and map domain errors to status and JSON bodies; SQL, file mutation, indexing and sync semantics stay out of controllers. When moving routes, preserve paths, status codes, error bodies, ETags, cache headers, security checks and size limits, and do not move unrelated helpers between families just to shrink one. The request-layer rules of #1424 apply to every route and are not a move regression: a JSON route refuses a non-object or malformed body with the `invalid_request` 400, a known path asked with another method is 405 with `Allow`, and `;params` stay part of the path (`docs/http-server.md`).

## Current persistence vs target architecture

PostgreSQL is the only Library store; do not reintroduce a SQLite path. The current storage tree and sync protocol are correctness constraints, not permanent architecture: #310 targets authenticated multi-user, multi-Library operation and #311 a storage-backend abstraction with a configurable data root. Preserve current behavior unless the task is an approved migration slice, and do not add boundaries that encode single-owner, absolute-path or process-local assumptions.

## Cross-domain contracts

Some backend invariants are written in `frontend/AGENTS.md` and the docs it routes to. **Do not skip them on a backend-only change**; load the smallest applicable route below.

### Offline / sync / local-first

Before changing the family rule modules (`backend/domain/*/*_rules.py`, `backend/domain/annotations/rules.py`), `backend/sync/`, durable-operation handlers, conflict/revision semantics, acknowledgement/ledger behavior, or other offline/local-first backend surfaces:

1. read `docs/agent-rules/offline-pwa.md` as the rule router;
2. use `docs/agent-context/sync-map.md` to load `offline-foundations.md` plus only the relevant domain leaf files and semantic sections;
3. also follow the Offline / PWA section in `frontend/AGENTS.md` for the shared durable-intent / disposable-cache / online↔offline convergence invariants that apply across HTTP and sync.

Only shared protocol/coordinator changes that genuinely span many durable families should load many leaves; a single-family backend change should not pay the context cost of unrelated families.

### Research network / Research Graph

Before changing `domain/research/`, `api/concepts.py`, `api/positions.py`, `api/arguments.py`, `api/research_notes.py`, `research_graph.py`, `research_markup.py`, or related research API/controllers, read the **Research network** and **Research Graph** sections in `frontend/AGENTS.md` (canonical DB/index/deletion/privacy invariants). Do not treat the derived research index or graph projection as authority for destructive mutation.

### Saved Views

Before changing Saved Views HTTP/API or search-definition persistence (`api/saved_views.py`, `api/search.py` and related DB/search paths), read the **Saved Views** section in `frontend/AGENTS.md` (definitions vs membership, reuse of normal search, privacy of names/definitions, no executable arbitrary rules).

## Library isolation (row-level security)

Every table with a `library_id` column forces the `library_isolation` policy
(`docs/postgresql-architecture.md` §9.4). A transaction sees only the Library
it entered with `enter_library` (done by `LibraryScope`), or every row inside
`enter_instance_scope(tx, InstanceScope.<reason>)`. Both live in
`backend/db/library_isolation.py`; never write `prks.scope` or
`prks.library_id` anywhere else (check_invariants `INV-RLS-001`). Widen to
instance scope only for the smallest block that must see other Libraries or
NULL-Library rows, and add the module and reason to `INSTANCE_SCOPE_CALLERS`
in `tests/pg/test_library_isolation.py`. PRKS never connects as a superuser
or `BYPASSRLS` role; startup refuses one.

## Mutation owners

Each kind of state has one owner module (`docs/postgresql-architecture.md` §5.6). Call its commands. Never write its SQL elsewhere. `INV-OWNER-001` (`scripts/invariants/boundaries.py` `OWNED_SQL_WRITES`) guards Library settings (`app_settings.py`), a Work's `updated_at` (`revisions.touch_works`; `metadata.py` also sets it in the same statement that edits a Work field), the Concept, Position and Argument tables (`research/concepts.py`, `positions.py`, `arguments.py`) and the job queue (`jobs/queue.py`, `jobs/prune.py`). It reads SQL with `scripts/invariants/sql_writes.py`, the reader the Work metadata writer audit uses. Library restore and its staging (`COMPOSED_SQL_WRITERS`) replace rows with their archived values, `updated_at` included, so they write through composed table names. Anywhere else, a composed write target that may name an owned table fails the check. A composed target that cannot name one, such as `derived.{table}`, passes.

## Mutation outcomes (#822)

- Every mutation route MUST declare `outcome` (`backend/web/routing.py`, `Outcome`). Choose the strongest class that is true. A new route MUST NOT be `unprotected`: `tests/test_web_routing.py` pins that set.
- A `keyed` route's command MUST run its effect through `request_outcomes.keyed()` in the effect's own transaction. The dispatcher answers a recorded outcome before the route runs, as `200` with the recorded body, so the recorded answer MUST be the route's whole `200` body. A user-visible effect MUST commit in the keyed transaction; work done after it is limited to derived files and MUST check `RequestKey.replayed`.
- Rules and verification: `docs/mutation-coordinator-stall-design.md`.

## Logging privacy

Logs are metadata-only. Never log user/library content, request bodies/query strings,
titles, notes, annotations, names, filenames/absolute paths, user URLs, headers,
raw browser messages/stacks, qpdf stderr, or str/repr(exception).

Use `backend/runtime/log_safety.py` for route/id/error normalization.
Unexpected traceback logging must go through the privacy-safe formatter.
Lowering `PRKS_LOG_LEVEL` / `PRKS_LOG_FILE_LEVEL` must never unlock raw data.

## Performance

Performance work must measure before optimizing.

Runtime performance metrics are aggregate and privacy-safe; never record request
bodies/query strings, search terms, library metadata, filenames/paths, SQL params,
or dynamic user labels.

Do not add schema indexes, caching, threading or database tuning solely because an
endpoint appears theoretically expensive; use measured diagnostics first.

Performance instrumentation must never be required for application correctness.

Catalogue/list SQL must not compute per-row counts with a correlated scalar
subquery (`(SELECT COUNT(*) FROM child c WHERE c.parent_id = p.id)`); aggregate
once with `GROUP BY` in a CTE or joined derived table. `scripts/check_correlated_catalog_counts.py`
(#192, Fast Static Analysis) fails new instances; existing debt is listed with
its owning issue in `scripts/correlated_catalog_counts_allowlist.json` and may
only shrink. See the script docstring for codes and the reviewed escape hatch.

## Storage root (storage-architecture Phase A)

`docs/storage-architecture.md` is the design authority. Root selection lives only
in `storage/resolver.py`; never read `PRKS_STORAGE` or the bootstrap file
elsewhere, and never let testing mode consult the bootstrap file or a platform
default. Every bootstrap-config write goes through `BootstrapConfigStore`
(config lock, re-read, expected-state check, atomic replace). Only the holder of
a root's `root.lock` lease writes its `prks-root.json`; lease diagnostics in the
marker are never lock authority. The one exception is the PostgreSQL database
pairing (`instance_id`, `start_generation`, `start_token`;
`docs/postgresql-architecture.md` §11.1): only `root_marker.claim_root` (under
the exclusive `root.claim` lock) and `root_marker.bump_start_generation` change
those fields, under the **shared** `root.lock`, and `write_marker` refuses to
change them. The marker, the lease file, `root.claim` and the bootstrap
config are operational and never backup payload. The PostgreSQL Library
stores managed PDFs and portraits as immutable objects through
`storage/objects.py` (`StorageBackend`, Phase B); new file-backed state goes
through it too, never through raw paths under the root.

## Backup and restore

Backup/restore code must never operate on production storage during tests.

Library backup and restore are format 2 on PostgreSQL (`backend/domain/maintenance/`,
`docs/postgresql-architecture.md` §11.3, §11.4; read the module docstrings before changing
them). Do not add a library-scoped table without classifying it in
`domain/maintenance/tables.py` (`tests/pg/test_backup_tables.py` fails an
unclassified one), and do not add a persistent component under the root
without classifying it in the storage inventory (`docs/storage-architecture.md`).

`thumbs/` and the `derived` schema are derived and are not backup state. A
committed restore enqueues `derived.rebuild` for the derived rows (search,
extracted text, research index); thumbnails are cache files regenerated from
the PDFs.

Restore validation and staging (R0, R1) complete before anything another
session can see changes. The replace is one SERIALIZABLE transaction (R4):
a run that stops before it leaves the previous Library; only R4 commits the
restored one. Objects the old catalogue named and the restored one does not
get a `hold` claim and are never deleted automatically.

Backup archives and uploaded restore archives written under the root follow
the `backend/storage/fs_durability.py` convention (`domain/maintenance/backup.py`,
`upload.py`): the file is flushed before it is renamed or used, and the
directory is synced after a rename.

Do not use `ZipFile.extractall()` on unvalidated backup input.

Do not log archive paths, PDF names, manifest contents, or raw restore errors.

## PDF text index

Extracted PDF text is derived, never canonical. It goes only into the
`derived` schema (`derived.asset_text`, keyed by Asset and `content_sha256`),
never into a `prks` table; a command that gives a managed-file Asset new bytes
calls `backend.domain.search.text.content_changed` in its own transaction, and
the `text.extract` job writes the row (`docs/postgresql-architecture.md` §8.3,
§16 decision 5).

Do not add the `derived` schema to backups.

Do not treat an extraction exception as a successful empty PDF.

Do not preserve stale searchable text after the canonical PDF changes.

Derived rows may be rebuilt from canonical state (`derived.rebuild`);
`prks` tables never receive that treatment.

## PDF page labels

A page label is display and citation text (#446). Never key an annotation,
a reading position or any other stored state by a label: labels repeat and
change. The page index is the coordinate.

`prks.asset_page_labels` is canonical; the `/PageLabels` in the working
bytes are written from it by the `pdf.page_labels` job
(`backend/domain/page_labels/materialize.py`; read its module docstring
before changing it). Do not write PDF bytes for labels anywhere else, and
do not read labels for display from the working bytes. A command that gives
an Asset new working bytes calls `page_labels.materialize.bytes_rewritten`
in its own transaction; a replacement calls `document_replaced`. An Asset
without a row MUST hold working bytes that came from ingest: `pdf_current`
relies on it. A row with a user mapping MUST hold the native labels of the
Asset's current upload: a replacement that keeps the mapping stores both in
its own command. Without a user mapping the job writes the upload's own
rules (`rules.in_force`), never the row's bounded copy of them. A repaired PDF
is the exception: the row holds the page count and labels of the copy, because
the damaged upload cannot say them.

## Post-delete cleanup recovery

Deleting a Work, replacing its PDF, or anything else that stops naming an
object commits the catalogue change first and removes bytes afterwards.
`backend/domain/objects/lifecycle.py` owns the lifecycle
(`docs/postgresql-architecture.md` §7.4, §11.2, §11.3); read its module
docstring before changing it. The rules that must not be weakened:

- **A claim is recorded in the transaction that stops naming a key**
  (`release`, in the caller's Library command), and by the orphan sweep for an
  object nothing ever adopted. Recording never deletes. Claims store keys,
  never absolute paths.
- **Only `settle` deletes**, after re-reading every reference to the key
  (from any Library: one data root serves them all) under the key's
  `pg_advisory_xact_lock`, and it deletes the claim in that same transaction
  once nothing is owed. An adopter takes the same lock, so either order is
  safe.
- **The reference check is three-valued.** `None` ("not known") deletes
  nothing and settles nothing.
- **A `hold` claim** (restore's replaced objects) is never settled
  automatically, and a Library's claims are settled only while its objects
  lock is free (a running backup holds it).
- Retries and the orphan sweep are bounded, lease-fenced job passes
  (`objects.cleanup`, `objects.sweep` in `backend/domain/objects/jobs.py`),
  never an unbounded scan at startup.
- **Stale write temporaries** (`.prks-write-*.tmp`, never keys, left only by a
  write killed mid-stream) are the one thing the sweep deletes directly: the
  completing `objects.sweep` pass lists a bounded number older than the
  grace period outside any transaction, then removes them (each checked
  again) inside its lease-fenced transaction, so no transaction stays open
  over the directory scan.

Derived state (search rows, research index rows, thumbnails) is disposable:
rebuild it from canonical state instead of keeping retry records for it.

## Database schema changes

Never ALTER/CREATE/DROP schema objects from feature/request code, and never
swallow schema-runner failures.

PostgreSQL schema (`docs/postgresql-architecture.md` §4.4):
`backend/db/schema/NNN_name.sql` are pre-1.0 baseline
files applied in order by `backend/db/migrate.py`, which records each file's
SHA-256 and refuses a database whose applied file has since changed. Each lane
edits only the files it owns (§15.2), schema-qualifies every name (the runner
applies files with an empty `search_path`), and regenerates
`backend/db/schema/snapshot.json` with `scripts/check_pg_schema.py --write` in
the same PR. Never index, default or generate a column from
`prks.search_norm` (§8.3; the snapshot check fails it), and give any SQL function
that an index, default or generated column calls a `BEGIN ATOMIC` body: the
check refuses stored values computed through string-bodied functions, whose
calls the catalog does not record. The runner never reads
or writes the data root; the root claim and start generation belong to
`backend/domain/identity/root_pairing.py`.

## Bulk work mutations

Bulk work mutations must be validated before modification and commit atomically.

Do not implement frontend bulk operations as one HTTP mutation per selected work
when a transactional bulk backend operation exists.

Bulk selection is ephemeral route-local UI state; it is not canonical application
data.

Adding new bulk actions requires explicit server-side action validation. Never
allow arbitrary field names or dynamic method dispatch.

Bulk deletion is not part of generic organization semantics and requires a
separate reviewed design.
