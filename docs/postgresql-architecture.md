# PostgreSQL canonical backend for PRKS 1.0

This is the design of PRKS's relational store. PostgreSQL is the only Library
backend: the SQLite runtime, its schema, migrations, backup format 1 and the
processing inbox are deleted (#641). The decisions in [§0](#0-decisions) and
[§16](#16-maintainer-decisions) are approved (#613, #619); the audit of the
pre-0.8 SQLite code and the implementation plan this design started from are
in the file's git history.

**Release policy.**

- Before **v1.0.0**, backend APIs, database schemas and internal
  implementations may be replaced without compatibility with prerelease
  versions. There is no SQLite → PostgreSQL upgrade path.
- Intended functionality and the data-safety guarantees are kept while
  developing. Destructive work runs only against isolated fixtures, and PRKS
  never silently destroys unknown personal files.
- From **v1.0.0**, released library data survives supported upgrades through
  tested forward migrations, and the public API and backup format follow a
  documented versioning policy.

**Ownership.** This document owns the relational store, the persistence and
transaction boundary, the PostgreSQL schema, search on PostgreSQL, the
job/outbox mechanism, the PostgreSQL backup format and the Compose
deployment. It builds on, and does not replace:

- **#60** ([work-identity-model.md](work-identity-model.md)): the meaning of
  Work, Manifestation and Asset (§6.4 lists the mechanics that differ).
- **#311** ([storage-architecture.md](storage-architecture.md)): the data
  root, storage keys, the `StorageBackend` boundary, the root marker and
  relocation. This document fills in the PostgreSQL half of its §9 and §12.
- **#612**: first-run configuration and the browser onboarding flow (§9, §12
  supply its server-side prerequisites).
- **#45**: the versioned API contract (§9.4, §13).
- **[local-first-sync.md](local-first-sync.md)**: durable-operation
  semantics. §10 says which server mechanics PostgreSQL changes.

Contents:

0. [Decisions](#0-decisions)
1. [Current-state inventory](#1-current-state-inventory)
2. [Technical limitations of the current backend](#2-technical-limitations-of-the-current-backend)
3. [Target architecture](#3-target-architecture)
4. [Technology choices and alternatives](#4-technology-choices-and-alternatives)
5. [Application and domain boundaries](#5-application-and-domain-boundaries)
6. [Schema](#6-schema)
7. [Transactions, locking, idempotency and concurrency](#7-transactions-locking-idempotency-and-concurrency)
8. [Search, Unicode and indexing](#8-search-unicode-and-indexing)
9. [Users, Libraries, authentication and authorization](#9-users-libraries-authentication-and-authorization)
10. [Browser save, sync and offline under a central server](#10-browser-save-sync-and-offline-under-a-central-server)
11. [Managed files, storage pairing, backup and restore](#11-managed-files-storage-pairing-backup-and-restore)
12. [Jobs, workers and deployment](#12-jobs-workers-and-deployment)
13. [Tests, gates and what is retired](#13-tests-gates-and-what-is-retired)
14. [Risk register](#14-risk-register)
15. [Implementation sequence](#15-implementation-sequence)
16. [Maintainer decisions](#16-maintainer-decisions)

---

## 0. Decisions

Each row is an approved decision. §16 records the maintainer's answers to
the questions that needed an explicit choice.

| # | Topic | Decision |
| --- | --- | --- |
| PG1 | Engine and version | PostgreSQL **18** is the baseline and the only supported engine from 0.8. CI also runs against 19 once it is released. Nothing relies on a feature newer than 18. |
| PG2 | Clean start | One fresh 0.8 schema. No SQLite → PostgreSQL data migration, no import of pre-0.8 archives, and no dual canonical database at runtime. A root that still holds `prks_data.db` is refused, never modified or deleted (§11.6). |
| PG3 | Driver | **psycopg 3** (synchronous API) with **psycopg_pool**. No ORM. SQL stays hand-written, in domain modules, with typed row results. |
| PG4 | Migrations | A small in-repo runner over ordered plain-SQL files, guarded by an advisory lock, with checksums of applied files. Before 1.0 the schema is a directory of per-domain baseline files that may be edited in place; at 1.0 it is frozen into a numbered baseline and only forward migrations follow (§4.4). |
| PG5 | Boundaries | Domain packages own **commands** (one transaction each, owning revision bumps and side-effect enqueueing) and **queries** (one read snapshot each). HTTP adapters and sync handlers call commands and queries and never see a connection. A static gate keeps psycopg imports inside `backend/db/` and the domain packages (§5). |
| PG6 | Tenancy | Every library-scoped row carries `library_id`. Child-to-parent foreign keys are composite `(library_id, …)`, so the database refuses a cross-Library reference. Entity IDs stay globally unique (§6.2). |
| PG7 | IDs | Keep the prefixed text IDs (`W-<32 hex>` and so on) as the stored and wire identity, with a per-table `CHECK` on the format. Clients keep minting IDs for durable creates (§6.3). |
| PG8 | Work–Manifestation–Asset | Born authoritative. The baseline has no legacy `works` bibliographic or file columns, no mirror views or triggers, no `legacy_inferred_video_urls`, no `migration_quarantine` and no retirement guard. The legacy JSON shape is produced by the projection module only (§6.4). |
| PG9 | Text identity | One normalization rule (NFC, whitespace collapse, Unicode full case folding) shared by PostgreSQL, Python and TypeScript, proven by shared test vectors. Uniqueness is enforced by unique indexes on stored `*_key` columns (§8.1). |
| PG10 | Collation | Databases are created with the **builtin** locale provider (`PG_UNICODE_FAST`), so indexes never depend on the host's glibc or ICU version. Natural-language ordering for display uses an explicit ICU collation where it matters (§8.2). |
| PG11 | Search | PostgreSQL full-text search with a PRKS text-search configuration (`simple` dictionary plus `unaccent`, no stemming) and `pg_trgm` for substring and fuzzy matching. Search documents and extracted PDF text live in a rebuildable `derived` schema in the same database, excluded from backups (§8). |
| PG12 | Isolation and locking | Commands run at READ COMMITTED and lock the revision rows they decide on. Commands that span many aggregates (merges, bulk edits, restore) run SERIALIZABLE with bounded automatic retry, and so does every command that adds rows to a table a merge reads as a set (its peer tables), because PostgreSQL's guarantee holds only among SERIALIZABLE transactions (§7.1). Multi-statement reads run in a REPEATABLE READ READ ONLY snapshot (§7). |
| PG13 | Process-local state | Nothing that correctness depends on stays in process memory. The access gate, save-confirm tokens, path and materialization locks, backup staging tokens and the cleanup runner move to rows, row locks or advisory locks (§7.5). |
| PG14 | Managed objects | Object bytes become **immutable per storage key**. Linearization, materialization and replacement write a new key and switch the Asset's locator in the catalogue transaction. The old key is released through the existing cleanup-claim model (§11.2). |
| PG15 | Jobs and outbox | One PostgreSQL `jobs` table, enqueued in the same transaction as the mutation that needs it, claimed with `FOR UPDATE SKIP LOCKED`, woken by `LISTEN/NOTIFY`. The jobs table **is** the internal outbox. No Redis, no broker, no separate event table until an external subscriber exists (§12.1). |
| PG16 | Authentication | One owner account per instance in 0.8, Argon2id password hashes (`argon2-cffi`), opaque server-side sessions in PostgreSQL, HttpOnly SameSite cookies, and the existing Origin checks hardened for HTTPS and proxies (§9). Row-level security backs Library isolation (§9.4, #1601). |
| PG17 | Library selection | A request's Library comes from the authenticated session in 0.8 (one Library). It travels in an explicit request context, so a later path- or header-based selector is a routing change, not a domain change (§9.4). |
| PG18 | Sync protocol | The durable-operation protocol, its conflict units, revisions, ACK shapes and the browser stores keep their semantics. Only the server mechanics move to PostgreSQL. Browser databases become scoped to instance, Library and user (§10). |
| PG19 | Backup | A PRKS-owned logical archive (format 2): a consistent snapshot of the Library's canonical rows in text `COPY` with a typed interchange contract, credential-free attribution identities, and every object the rows reference, verified before publishing. Restore drains writers behind a committed maintenance flag, commits in **one PostgreSQL transaction** that also enqueues its follow-up jobs, and advances a per-Library **epoch** that fences pre-restore jobs, requests and browser outboxes (§11.4). `pg_dump` stays an operator tool for whole-cluster disaster recovery, not the library backup. |
| PG20 | HTTP server | Uvicorn, with PRKS's own plain ASGI adapter (`backend/web/`) and no web framework. PRKS code stays synchronous on a bounded thread pool (`PRKS_HTTP_THREADS`), in one process. It replaced the stdlib HTTP server before 1.0 (maintainer decision 2026-11-19, #1329; §4.5, `docs/http-server.md`). |
| PG21 | Deployment | Compose runs `postgres:18` (or PRKS's image built from it, only if a PRKS `unaccent` rules file is needed, §8.3), a one-shot `migrate` service, `web` and `worker`. Database data lives in its own named volume, never inside the PRKS data root (§12.3). |
| PG22 | Transition | The PostgreSQL implementation was built beside SQLite family by family, behind parity tests; SQLite was deleted in the release that switched (#641). |

---

## 1. Current-state inventory

Retired. This section audited the pre-0.8 SQLite backend the design started
from; that code is deleted. See the file's git history.


## 2. Technical limitations of the current backend

Retired with §1. In short: one writer per process, correctness held in
process memory, no accounts, ASCII-only identity and search, SQL spread
across the HTTP and sync layers, the #60 model as a trigger projection,
heavy work inline in requests, file-format-specific backup, and no server
deployment. Each is answered by a section below.

---


## 3. Target architecture

```text
 Web UI (Vue) ── durable ops ──┐      future clients (Android, MCP, capture)
   IndexedDB: queue / cache /  │                 │
   editor recovery (scoped)    │                 │
                               ▼                 ▼
                  HTTP adapter (Uvicorn + PRKS's ASGI adapter, §4.5)
                  host/origin checks · session auth · request context
                               │
              ┌────────────────┴─────────────────┐
              │  application layer (backend/domain/<family>)
              │  commands: validate → authorize → one transaction
              │            → revision bumps → enqueue jobs
              │  queries:  one read snapshot → typed rows → projection
              └────────────────┬─────────────────┘
                               │ backend/db: pool · tx helpers · errors · migrations
                               ▼
                         PostgreSQL 18
       ┌──────────────┬──────────────┬───────────────┬──────────────┐
   schema prks     schema derived   jobs (outbox)   sessions / identity
   canonical rows   search docs,    claimed with     instance, users,
   revisions,       PDF text,       SKIP LOCKED      libraries
   sync ledger      mentions
                               │
                    worker process (same codebase)
         text extraction · research reindex · object cleanup · backups
                               │
                StorageBackend (#311): LocalFilesystemStorage
                data root ⇄ database paired by storage_root_id
```

The shape is the #310 modular monolith. One codebase runs as `web`, `worker`
and one-shot admin commands. A personal installation may run the worker as a
thread inside `web` (§12.2). There is no microservice, broker or cache tier.

---

## 4. Technology choices and alternatives

### 4.1 PostgreSQL 18

18 is the baseline because it was the newest stable release with the longest
support window (end of life November 2030), and because it brings features
this design uses directly:

| Feature (new in 18 unless noted) | Used for |
| --- | --- |
| `casefold()` and the builtin `PG_UNICODE_FAST` locale | Unicode full case folding in identity keys without ICU/glibc dependence (§8.1–8.2) |
| `uuidv7()` | Time-ordered surrogate keys for internal high-volume tables (jobs, sessions), where client-minted IDs are not needed |
| `OLD`/`NEW` in `RETURNING` | Commands that must report the previous value (convergent ACKs) without a second read |
| Asynchronous I/O | Faster sequential scans and vacuums; no code change |
| Data checksums on by default at `initdb` | Storage corruption detection in the Compose image |
| `pg_upgrade` keeps planner statistics | Smoother post-1.0 major upgrades |
| Deferrable foreign keys (all versions) | Work ↔ primary Manifestation ↔ primary Asset pointers without triggers (§6.4) |
| Transactional DDL (all versions) | All-or-nothing migrations and the restore commit (§4.4, §11.4) |

The 18 release notes warn that full-text search and `pg_trgm` behavior can
change under non-libc providers after `pg_upgrade`, and recommend reindexing
those indexes. The search indexes live in the rebuildable `derived` schema, so
"rebuild derived" is the supported answer after any major upgrade (§8.6).

Alternatives considered: **17** (no `casefold()`/`PG_UNICODE_FAST`; identity
keys would need ICU or Python-only folding), and **SQLite** (#310 rejected
it as the long-term store; §2).

### 4.2 Driver and data access

**psycopg 3** (3.3.x, Python ≥ 3.10), synchronous API, `dict_row` or typed
`class_row` factories, server-side parameter binding, `COPY` support for
backup and restore, `LISTEN/NOTIFY` for the worker, and good typing for
Pyright. Install `psycopg[binary]` for development and CI; the Docker image
may use `psycopg[c]` against the image's libpq (either is pinned in
`dependency-inventory.json`).

| Alternative | Why not now |
| --- | --- |
| asyncpg | Async-only; PRKS code is synchronous and runs on worker threads. Making the domain code async adds risk without a measured need. |
| psycopg async API | Same reason. Revisit only together with an ASGI server (§4.5). |
| SQLAlchemy ORM | #179/#310 reject a generic ORM rewrite. PRKS's rules (revisions, conflict units, composite ownership) are explicit SQL decisions; an ORM would hide them and add a unit-of-work model that competes with the sync protocol. |
| SQLAlchemy Core (no ORM) | Credible, but its value (dialect portability, expression building) matters little once PostgreSQL is the only engine, and it would be the only reason to adopt SQLAlchemy. Plain SQL in domain modules plus typed rows is smaller. Revisit if dynamic query building (Saved Views, advanced search) grows enough to need it. |
| pg8000 | Pure Python, slower, weaker `COPY` and typing support. |

### 4.3 Connection pooling

`psycopg_pool.ConnectionPool` (3.3.x) inside each process. Defaults:
`min_size=1`, `max_size=10` for `web` (`PRKS_DB_POOL_MAX`), `max_size=4` for
`worker`, `max_idle=300 s`, `timeout=10 s` to obtain a connection, `check`
on borrow. Every pooled connection sets `application_name`
(`prks-web`/`prks-worker`), `statement_timeout` (30 s default, longer for
named maintenance commands), `idle_in_transaction_session_timeout` (60 s) and
`lock_timeout` (5 s).

These defaults are for request and ordinary worker sessions. **Backup,
restore and `rebuild-derived` run on their own dedicated connection**, not a
pooled one, with `idle_in_transaction_session_timeout = 0` (a backup holds
its exported snapshot and the shared objects lock while it copies files
without issuing queries) and no inherited `statement_timeout`. Every lock
wait in those protocols runs inside an explicit short transaction that sets
its own bounded `lock_timeout` with `SET LOCAL` and commits as soon as the
lock is held. `SET LOCAL` is never issued in autocommit mode, where
PostgreSQL ignores it with a warning. The setting reverts at commit, and the
session-level advisory locks taken inside stay held. The R3 drain of
in-flight commands and the wait for a running backup copy (§11.4) use a
configurable drain timeout (default 5 min) whose expiry aborts the restore
cleanly, never the 5 s default. A rollback does not release session-level
advisory locks already taken in that transaction, so every abort path calls
`pg_advisory_unlock_all()` (or closes the dedicated connection) before it
finishes.

The HTTP server's thread pool (`PRKS_HTTP_THREADS`) can be larger than the
database pool (`docs/http-server.md` says how to size the two). Pool
exhaustion is a 503, never a hang, and a test pins that behavior. A route
answers it with `Retry-After`; admission and the sign-in routes answer a
plain 503 `unavailable`.

PgBouncer is **not** part of the design. A personal or small self-hosted
deployment does not need it. If a deployment adds it, it must run in session
mode, because the job worker uses `LISTEN` and commands use advisory locks.

### 4.4 Schema migrations

**Recommendation: an in-repo runner over plain SQL files** (estimated at a few
hundred lines including tests), because PRKS already owns one and its rules
are specific:

- **Layout.** `backend/db/schema/` holds ordered files. Before 1.0 they are
  per-domain *baseline* files (`010_instance.sql`, `020_identity.sql`,
  `100_works.sql`, `110_people.sql`, …), each owned by one family
  (§15.2), applied in order to an empty database. They may be edited in place,
  and every fresh test database is rebuilt from them.
- **At v1.0.0** the baseline is frozen: the files are concatenated into
  `0001_baseline_v1.sql`, the runner records it as applied, and from then on
  only new numbered forward migrations are added. A migration file is never
  edited after release.
- **Runner.** Only `prks migrate` applies files, connected as the schema
  owner (with `--testing`, `serve` also does, with the testing owner
  account; under the runner's lock and before the first write, the runner's
  own session proves again that it and the runtime role reach the one
  testing database, as roles the start accepts, and `--reset-db` does the
  same in its drop transaction; the start after a reset serves the
  database that the reset emptied). `serve` and `worker` connect as a runtime role and only verify
  the schema (§9.4). The worker embedded in `serve` connects with the web
  pool's connection string and its own pool settings. The runner opens its own dedicated connection,
  never a pooled one, takes `pg_advisory_lock` on a fixed key, and closes
  that connection on every success and failure path, which releases the
  lock (session-level advisory locks outlive the per-file commits). It
  creates `prks.schema_migrations(version, name, sha256, applied_at)`, refuses
  to run if an applied file's checksum changed or if the database is newer
  than the code, and applies each pending file in its own transaction. DDL
  failures abort and are never swallowed. Before 1.0 a changed checksum means
  a baseline file was edited in place after this database applied it; the
  database is not upgraded in place, so `migrate` and startup stop with a
  message naming the file and saying the instance must be recreated (PG2,
  clean start). Test and development databases are rebuilt from the files and
  never hit this.
- **Schema check.** A test builds a database from the files and compares its
  catalog (tables, columns, types, constraints, indexes, functions, extensions)
  against a checked-in normalized snapshot `backend/db/schema/snapshot.json`.
  After 1.0 the same test also compares a *migrated* old baseline with a fresh
  one.
- **Startup validation** checks only `schema_migrations` and the
  instance/storage pairing; it never introspects every index on every start.

| Alternative | Trade-off |
| --- | --- |
| Alembic | Mature, but brings SQLAlchemy, Python-scripted revisions, a revision graph and autogenerate built for ORM models. PRKS would use none of the ORM side. |
| yoyo-migrations | Small and SQL-friendly, but its transaction and locking model differs from what PRKS needs (one advisory lock, per-file transactions, a snapshot test), and it would still need PRKS's checksum policy around it. |
| sqitch, dbmate, Flyway | Good tools, but each adds a non-Python runtime (Perl, Go binary, JVM) to the image and to every developer machine. |

### 4.5 HTTP server

Python documents its stdlib `http.server` as unsuitable for production, and
1.0 is a self-hosted Web release. On 2026-11-19 the maintainer chose to
replace it rather than harden it behind a reverse proxy (#1329). Its
prerequisite, the route-family extraction (#67, PG-C3 #642), was done, so the
change swapped the transport and kept the routes.

PRKS serves through **Uvicorn** (`docs/http-server.md`). PRKS's own plain
ASGI adapter (`backend/web/asgi.py`) does the work a framework would: request
admission, host and origin checks, request IDs, security headers, streamed
bodies, client disconnects and static files. Starlette was planned for that
layer and dropped on 2026-11-20, because it would replace little PRKS code for
a new runtime dependency. PRKS code stays synchronous on a bounded thread pool,
in one web process, with a graceful drain on stop. The access gate and
save-confirm tokens that tied it to one process were deleted in #1331 (§7.5).
More web processes may serve one root side by side: each holds `root.lock`
shared, and `open.lock` (`backend/storage/root_binding.py`) only makes their
starts take turns through the preflight probes. Two-process tests cover the
restore fence, the backup snapshot and one field edited from both
(`tests/pg/test_postgres_library_start.py`).
Gunicorn, Cheroot and Waitress were evaluated and rejected. The stdlib server
is deleted, with no fallback. Reverse-proxy exposure stays the recommended
setup for the internet (§14, R9).

### 4.6 Jobs

A PRKS-owned PostgreSQL job table (§12.1). Alternatives:

| Alternative | Trade-off |
| --- | --- |
| Procrastinate | PostgreSQL-backed and well designed, but async-first and opinionated about its own schema, worker and retry model. PRKS's job set is small and needs the same transaction as canonical writes. |
| Celery / RQ / Dramatiq | Need Redis or RabbitMQ; #310 forbids a mandatory broker. |
| Threads inside the web process only | No durability across restarts, which is the current gap. |

### 4.7 Other libraries

- **`argon2-cffi`** for password hashing (already a #179 candidate).
- **`fido2`** (Yubico) for the WebAuthn passkey ceremonies (#1782). Its one
  dependency is `cryptography`. `py_webauthn` was the alternative: it brings
  five packages (`pyOpenSSL`, `cbor2`, `pyasn1`, `pyasn1-modules`,
  `cryptography`) for the same checks. PRKS checks the signature counter
  itself, because `fido2` does not.
- **`cryptography`** is also pinned directly in `requirements.txt`. The
  certificate expiry warnings (#1789) read `not_valid_after_utc`, which needs
  version 42 or later. The `fido2` range alone allows version 40.
- **No new search engine**: PostgreSQL FTS and `pg_trgm` are enough at
  personal-library scale. A dedicated engine may be evaluated later behind the
  search service boundary (#310).
- **Extensions**: `pg_trgm` and `unaccent`, both in core contrib and in the
  official image. Nothing else is required.

---

## 5. Application and domain boundaries

### 5.1 Layers

| Layer | Package | May import | Owns |
| --- | --- | --- | --- |
| HTTP adapter | `backend/web/`, `backend/api/<family>.py` | domain, `api_contract` | parsing, auth/session resolution, status codes, ETags, streaming |
| Sync adapter | `backend/sync/` (`protocol.py` plus one thin handler per family) | domain | envelope validation, ledger, ACK shape |
| Application/domain | `backend/domain/<family>/` (`commands.py`, `queries.py`, `rules.py`, `sql.py` as needed) | `backend/db`, `backend/storage`, other domains' public functions | validation, authorization, transactions, revisions, jobs, uniqueness, projections |
| Persistence plumbing | `backend/db/` | psycopg, psycopg_pool | pool, transaction helpers, error mapping, migrations, test provisioning |
| Storage | `backend/storage/` (#311) | stdlib | roots, markers, keys, backends |

Families: `works` (Work, Manifestation, Asset,
lifecycle, metadata, source, open state, bulk, BibTeX), `people` (persons,
roles, groups, publishers), `organization` (tags, folders, playlists),
`research` (Concepts, Positions, Arguments, notes, graph, wiki links),
`annotations`, `processing`, `search`, `saved_views`, `settings`, `identity`
(users, Libraries, sessions, devices) and `maintenance` (backup, restore,
cleanup, rebuilds).

### 5.2 Commands and queries

```python
# backend/domain/organization/commands.py (illustrative)
def add_work_tag(ctx: RequestContext, work_id: str, tag_id: str,
                 base_revision: int | None) -> CommandResult:
    # work_tags is a peer table of tag merge and Work merge (§7.1)
    with ctx.db.command(ctx, isolation="serializable") as tx:   # retried on 40001
        authorize(tx, ctx, Capability.EDIT_LIBRARY)
        rev = tx.lock_revision("work-tag", [work_id, tag_id])   # SELECT … FOR UPDATE
        ...                                                     # decision table
        tx.execute(sql.INSERT_WORK_TAG, {...})
        rev.advance()                                           # owned here
        tx.enqueue("search.refresh_work", key=work_id)          # same transaction
        return CommandResult.acknowledged(rev.value, changed=True)
```

- **A command is one transaction.** It takes the Library maintenance lock in
  shared mode and locks the Library row, authorizes the actor for the
  Library, then checks that the Library is not under maintenance and that its
  `epoch` equals the epoch the caller acted on (§11.4), and
  validates, decides against the current revision, writes, advances the
  revisions it touched, enqueues jobs and returns a result. The REST endpoint
  and the durable-operation handler for the same action call **the same
  command** (direct-endpoint parity, `local-first-sync.md`).
- **A query is one snapshot.** `ctx.db.query(ctx)` opens `REPEATABLE READ
  READ ONLY`, so a projection made from several statements can never mix
  pre- and post-write state (discussion #583, class 2).
- **Revision bumps belong to commands**, which is option (c) in discussion
  #583. Two structural guards back it (§13.2): a static gate forbids DML on
  revisioned tables outside `backend/domain/`, and every foreign key whose
  cascade would delete a row that owns a revision scope is `ON DELETE
  RESTRICT`/`NO ACTION`, so the owning command must delete children
  explicitly and advance or tombstone their scopes.
- **Post-commit side effects** (file deletion, re-extraction, research
  reindex) are never run inline after commit by the adapter. They are jobs enqueued inside the
  transaction (§12.1), so a crash between commit and side effect cannot lose
  them.

### 5.3 What is deliberately not introduced

- No repository interfaces, no generic `Repository[T]`, no unit-of-work object
  beyond the transaction helper, no dependency-injection container.
- No domain-event bus inside the process. The jobs table is the one
  asynchronous seam.
- No mapping layer between rows and "domain entities" where a typed row is
  enough. Rules live in plain functions.

### 5.4 Errors

`backend/db/errors.py` maps psycopg errors once:

| SQLSTATE | Mapping |
| --- | --- |
| `23505` unique violation | constraint name → domain code (`NAME_TAKEN`, `ALIAS_TAKEN`, `ANNOTATION_ID_CONFLICT`, …); an unknown constraint is a 500, never a silent success |
| `23503` foreign key violation | constraint name → `NOT_FOUND`/`IN_USE` domain codes |
| `23514` check violation | `INVALID_VALUE` with the field from the constraint name |
| `40001`, `40P01` serialization failure, deadlock | retried by the SERIALIZABLE helper (bounded); otherwise 503 `RETRY` |
| `55P03` lock not available, `57014` statement timeout | 503 with `Retry-After` |
| connection errors | 503; never ledgered as a terminal sync result |

Constraint names are therefore part of the schema contract and covered by the
snapshot test.

### 5.5 Transition facade

Retired (#642). Every route family is a module in `backend/api/<family>.py`
that calls domain commands and queries with the served Library's database
and the admitted `RequestContext`; `library_command` and `library_query`
authorize inside each transaction. `backend/library.py` keeps
`PostgresLibrary` (the database-plus-storage handle the routes hold) and
`NotPortedError` (answered 501). Tests call the same domain commands
directly (#1426).

### 5.6 Mutation owners

Each kind of state has one module that changes it. Other code calls that
module's semantic commands. Several commands and concurrent transactions
per owner are normal: one owner is not one function or one lock. This table
is the maintained inventory (#1752, #179). It names write sites found in
the code, not only the intended design. Update it when a write site, an
owner or a guard changes.

| State | Owner and commands | Other entry points | Guard | Status |
| --- | --- | --- | --- | --- |
| Browser disposable cache | `frontend/js/offline-store.js` (`commit`, one transaction per write); `offline-runtime.js` decides publication, invalidation and which cached value a read may serve | reads (`prksOfflineReadEntity`/`ReadList`, fetch helpers in `app.js`, the workspace existence read `prksWorkspaceMissingRoutes`), `prksOfflineCacheServerEntity` with a read mark, `markEntityChanged` and the domain `mark*Changed` helpers, ACK reconcilers | IndexedDB owners (ESLint `prks-io`); `tests/test_frontend_offline_store_owner.py` (no raw cache writer on the page, no store writer outside the owners, with negative cases); `run_cache_acceptance_selftest.js` | Adequate |
| Durable browser operations | `frontend/js/local-store.js` (queue, coalescing, edit bases); `sync-runtime.js` sends them | family state modules call `prksSync.store` commands | ESLint `prks-io`; `test_semantic_transport_owned_by_coordinator`; generated queue sequences (#1465) | Adequate |
| ACK reconciliation | `frontend-app/src/sync/reconcile.ts` (`prksSyncReconcile`) for ordering; each ACK runs in one cache unit (`runAckUnit`) | none | `test_ack_handlers_reach_the_cache_only_through_their_unit`; ACK ordering selftests per family | Adequate. PDF annotation ACKs order, patch and advance the set revision with `annotationAckSuperseded`, `applyAnnotationAck` and `annotationSetAfterAck` in the cache and in a mounted runtime alike |
| Discard of a durable operation | `offline-runtime.js` `discardOperation` (`prksOfflineDiscardOperation`): one rule per durable operation type in `DISCARD_CONSEQUENCES`; an unknown type is refused | Sync diagnostics, the Work metadata, source and Tag editors, the Folder Tag editor, the PDF annotation conflict row, refused Passage captures and refused Research Project changes resolve through `sync-runtime.js` `resolveConflict(op, 'apply' \| 'discard' \| 'adopted')`, which runs the discard rule on the stored conflict inside the queue transaction that removes it | `tests/test_frontend_discard_owner.py` (one rule per queued type; only the sync runtime calls the queue's resolver; the rule runs inside the removing transaction; no surface names the discard or a cache mark; `'adopted'` only after a reconciliation; negative cases); `run_discard_consequences_selftest.js` (discard before removal, refused discard keeps the row, a discard that loses to another tab stales nothing) | Adequate |
| Edit-base pins in the cache | `offline-runtime.js` `cacheEditBase` and `cacheOrderBase` (read side) and the field ACK reconcilers (ACK side); merge rules in `reconcile.ts` (`editBaseAfterRead`, `orderBaseAfterRead`, `acknowledgeEditBase`) | `argument-`, `position-`, `person-group-` and `playlist-state.js` call `prksOfflineCacheEditBase` / `prksOfflineCacheOrderBase` | `tests/test_frontend_offline_store_owner.py` (no generic merge on the page, with a negative case); Vitest rule cases; `run_ack_projection_write_selftest.js` | Adequate |
| Server sync ledger | `backend/sync/protocol.py`; one handler per family calls the domain | none | Import Linter `sync-above-domain`; ledger outcome tests (#1464) | Adequate |
| Field revision decision | `backend/domain/field_revisions.py` `refusal`: a pure rule, no database. It answers `FUTURE_REVISION` (400) or `REVISION_CONFLICT` (409), fitted by `fit_terminal_result`, or lets the edit continue | `apply_field_operation` of Arguments, Concepts, Positions, Folders, Playlists and Person Groups. Each caller keeps its validation, locks, transaction, revision reads and writes, acknowledgement and other refusals. A Work metadata, Person or Work source field reports another conflict shape, and list, membership and link operations compare other state: those decide in their own modules | `tests/test_field_revisions.py` (decision table; no caller decides a revision itself, with a negative case); `tests/pg/test_sync_field_revisions.py` (every caller, with a concurrent edit) | Adequate for these six |
| Mutation outcome by request key | `backend/domain/request_outcomes.py` | keyed routes through `dispatch.run_keyed` | pinned `UNPROTECTED`/`KEYED` route sets in `tests/test_web_routing.py` | Partly done (#822) |
| PDF annotation rows | `backend/domain/annotations/store.py` (+ `materialize.py`) | HTTP, sync handler `pdf_annotation.py` | Import Linter; PG race tests | Adequate on the server |
| PDF annotation client state | `frontend/js/pdf-annotation-state.js`: set revisions and the export claim (`runtime.annotationRevisions`); the confirmed set (`annotationCache`, `annotationState`) through `prksApplyPdfAnnotationAckToLiveRuntimes`, `prksAdoptPdfAnnotationSnapshot`, `prksAdoptServerPdfAnnotation` and `prksBindPdfAnnotationDocument`; `store.savePdfAnnotation` | viewer events in `works-pdf.js`; every save goes through the durable queue, and without writable IndexedDB markup is read-only | `tests/test_frontend_pdf_annotation_sync.py` (no write of the revisions or the confirmed set outside the owner, no full-set POST from the page, with negative cases); `reconcile.annotations.test.ts` | Open: viewer events, one export coordinator (#1677) |
| Managed PDF bytes, page labels | `backend/pdf/work_pdf_replace.py`; `backend/domain/page_labels/` | HTTP | storage invariants (`scripts/check_invariants.py`) | Adequate |
| Note save and drafts | `frontend-app/src/lifecycle/note-save.ts` (`prksNoteSave`); drafts in `editor-recovery` | Research Notes, Reminders | Vitest static check (#1684); #1678 acceptance orders in `research-notes-orders.test.ts` | Adequate |
| Work records, bulk, merge | `backend/domain/works/` commands; bulk changes Works through the single-Work writers (`bulk.py`) | HTTP, sync handlers, keyed create and merge (#822) | Import Linter; DML gate on revisioned tables (§5.2) | Adequate for rows and revisions |
| Work `updated_at` | `backend/domain/works/revisions.py` `touch_works`; `metadata.py` sets it in the same statement as a Work column | metadata, source, notes, roles, Folder filing, PDF annotations and page labels call `touch_works`. Tag links and Playlist membership do not move it | `scripts/check_invariants.py` `INV-OWNER-001` | Adequate |
| Research entities | `backend/domain/research/concepts.py`, `positions.py`, `arguments.py`. HTTP commands (`update`, `replace_*`) and sync operations (`apply_*_operation`) both call the same primitives (`set_field`, `set_identity`, `set_parents`, `set_sources`, `set_targets`, `insert`, `delete`), and each primitive advances its own revision scope | HTTP, sync handlers; Work merge and Work delete call `arguments.repoint_citations` / `release_work` / `advance_sources`; a Position or Argument refuses its delete while an Argument targets it | Import Linter; `INV-OWNER-001` (one writing module per Research table) | Adequate. Concept alias and parent edits do not move `concepts.updated_at`; Argument list edits move `arguments.updated_at`. No reader uses either |
| Processing drafts | `backend/domain/processing/` (`items.py` edit and delete, `uploads.py`, `imports.py`); an edit names each Folder, Person and Tag again and is refused when one is gone | Person merge, Tag merge and delete, Work merge rewrite draft references through Processing functions: draft Tags in `items.py` (`hold_tagged`, `retag`, `untag`), draft roles in `items.py` (`hold_person_drafts`, `person_roles`, `move_person`), the imported Work in `imports.py` (`imported_from`, `repoint`). Folder and Person delete cascade. A Person or Tag merge advances the revision of each draft it rewrites, and locks those drafts before its own rows. `repoint` moves no revision: an imported marker takes no edit | `INV-OWNER-001` (`prks.processing_items` writes only in `items.py`, `uploads.py`, `imports.py`; `prks.processing_item_drafts` only in `items.py`, `uploads.py`; draft roles and Tags only in `items.py`; restore and DB cascades excepted); `tests/pg/test_processing_queue.py` (stale edit after a Tag or Person merge is refused; a merge waiting on an edit moves and advances its reference; a Work merge re-points the imported marker; synced Tag merge takes no deadlock) | Adequate. Removals (Tag delete, Folder or Person delete) leave nothing a stale edit can restore, because an edit that names a gone record is refused |
| Jobs | `backend/jobs/queue.py`; `prune.py` (retention) | worker, embedded worker, restore | `INV-OWNER-001`; job tests | Adequate |
| Workspace | `frontend-app/src/workspace/` (built as `workspace-model.js`) owns the layout model and, in `named-decisions.ts`, every save, link, switch, archive and recovery decision; `workspace-persistence.js` owns the autosave, the write-ahead entries and the named workspace database, and runs each read-check-write in one transaction | tabs, the Workspaces form and the page-exit hook call `prksSaveNamedWorkspace`, `prksSetActiveNamedWorkspace`, `prksSetNamedWorkspaceArchived`, `prksDeleteNamedWorkspace` and the autosave scheduler | ESLint `prks-io`; `tests/test_frontend_workspace_persistence_owner.py` (only the persistence module names the storage keys, key prefixes, database and channel, and it does not publish those names on `window`; persistence takes each decision from the model; negative cases); `run_workspace_named_selftest.js`, generated `run_workspace_persistence_model_selftest.js`, E2E `test_named_workspaces.py` | Adequate. The raw IndexedDB plumbing stays: it is one `run(mode, body)` that resolves only on commit and aborts on a failed body, and the model selftest injects its schedules through the same backend seam. The vendored `idb` would replace about 40 lines and none of that behaviour |
| Research Projects | `backend/domain/projects/` (`projects.py`, `questions.py`, `links.py`); Work and Person merges move links through `links.move_work` / `move_person` | HTTP, sync handler `project.py`; in the browser, queued Project operations (`local-store.js`), ACK plans in `project-state.js` applied by `offline-runtime.js` `reconcileProjectOperation` | `INV-OWNER-001` (each Project table written only by its module); both request transports (`api/http.ts`, `request-coordinator.js`) refuse a page write to a Project or Passage route by the rule in `frontend-app/src/sync/queue-owned-writes.ts` (`http.test.ts`, `run_request_coordinator_selftest.js`); `tests/test_frontend_research_record_writes.py` pins the check and the reviewed network owners; `tests/pg/test_projects*.py`; `run_project_sync_selftest.js` | Adequate |
| Passages | `backend/domain/passages/passages.py` (create, `title`, delete); a Work merge moves them with their Asset by `ON UPDATE CASCADE` | HTTP, sync handler `passage.py`; in the browser, queued Passage operations, `passage-state.js` overlay, the reader capture | `INV-OWNER-001` (`prks.passages` written only by `passages.py`); `tests/test_frontend_research_record_writes.py`; `tests/pg/test_passages*.py`; `run_passage_sync_selftest.js` | Adequate |
| Library settings | `backend/domain/settings/app_settings.py` (`patch`). Device preferences stay in `localStorage`, one setter per key; a setting that names a deleted imported style reads as the default | the browser writes only through `prksPatchAppSettings` | `INV-OWNER-001`; `tests/test_settings_writer_boundary.py` (one settings PATCH sender) | Adequate |

"Adequate" means no second write path was found. It does not mean every
caller was proven correct.

---

## 6. Schema

### 6.1 Conventions

- **Two schemas plus extensions.** `prks` holds canonical and operational
  data; `derived` holds rebuildable projections (search documents, extracted
  PDF text, research mentions). Extensions `pg_trgm` and `unaccent` live in
  their own `ext` schema. `search_path` is set per connection
  (`prks, ext`), and migrations always schema-qualify. The migration runner
  therefore only ever targets the live schemas; restore staging builds its
  own schema without it (§11.4).
- **Types.** `text` for identifiers and free text (with `CHECK` limits where
  the API already enforces them), `bigint` for revisions and generations,
  `boolean` for flags, `timestamptz` for every instant (UTC on the wire),
  `jsonb` only where the value is document-shaped (annotation geometry, sync
  results, job payloads, a few settings). Bibliographic dates stay `text`,
  because "1968", "c. 380 BC" and "2024-03" are all valid inputs. A table that
  sorts or filters by such a date also stores its EDTF value and calendar
  ([dates.md](dates.md)).
- **Enumerations** are `text` plus `CHECK`, not PostgreSQL enum types, so a
  value can be added in a forward migration without type surgery.
- **Constraint naming.** `<table>_<cols>_key`, `_fkey`, `_check`, `_excl`,
  stable and mapped in §5.4.
- **No triggers for domain behavior.** The only triggers allowed are
  `updated_at` maintenance, if adopted at all. Pointer ownership is expressed
  with deferrable foreign keys (§6.4).

### 6.2 Tenancy: instance, users, Libraries

```sql
CREATE TABLE prks.instance (           -- exactly one row
  id               text PRIMARY KEY CHECK (id ~ '^IN-[0-9A-F]{32}$'),
  storage_root_id  text NOT NULL CHECK (storage_root_id ~ '^SR-[0-9a-fA-F]{32}$'),
  setup_state      text NOT NULL CHECK (setup_state IN ('unconfigured','bootstrapping','ready')),
  testing          boolean NOT NULL,    -- a testing database is never served by a non-testing process
  start_generation bigint NOT NULL DEFAULT 0 CHECK (start_generation >= 0),  -- §11.1
  start_token      text,                -- random, drawn by each bump and the claim (§11.1)
  prev_start_token text,                -- the token the last bump replaced (§11.1)
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX instance_singleton ON prks.instance ((true));

CREATE TABLE prks.users (
  id            text PRIMARY KEY CHECK (id ~ '^U-[0-9A-F]{32}$'),
  login_key     text NOT NULL UNIQUE,  -- identity key of the login name (§8.1)
  display_name  text NOT NULL,
  password_hash text,                  -- argon2id; NULL until set
  disabled_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE prks.libraries (
  id          text PRIMARY KEY CHECK (id ~ '^LIB-[0-9A-F]{32}$'),
  name        text NOT NULL,
  maintenance text CHECK (maintenance IN ('restore','rebuild')),
  maintenance_run uuid,                -- the restore/rebuild run that set it (§11.4)
  epoch       bigint NOT NULL DEFAULT 1 CHECK (epoch >= 1),  -- restore generation; +1 on every restore (§11.4)
  search_folding text,                 -- folding of the last completed search+text rebuild; NULL = none (§8.6)
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE prks.library_memberships (
  library_id text NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  user_id    text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('owner','editor','reader')),
  PRIMARY KEY (library_id, user_id)
);

CREATE TABLE prks.devices (            -- client/sync identity, never authentication
  id           uuid NOT NULL,          -- the browser's device_id
  user_id      text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  label        text,
  first_seen   timestamptz NOT NULL DEFAULT now(),
  last_seen    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE TABLE prks.sessions (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  token_sha256 bytea NOT NULL UNIQUE,  -- the cookie holds the token, the database its hash
  user_id      text NOT NULL,
  library_id   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  FOREIGN KEY (library_id, user_id)    -- a session exists only while its membership does
    REFERENCES prks.library_memberships ON DELETE CASCADE
);
```

The ID prefixes are `U`, `LIB` and `IN`. `entity_ids` warns
that prefixes are not types, and APIs keep pairing an ID with its type.

**Library scoping rule (PG6).** Every library-scoped table has `library_id
text NOT NULL`. Its own primary key stays the globally unique entity ID, and
it also declares `UNIQUE (library_id, id)`. Every child references its parent
through `(library_id, parent_id) REFERENCES parent (library_id, id)`. The
database therefore refuses a tag on another Library's Work, an annotation on
another Library's Asset, and so on, without any trigger. Uniqueness of names
is per Library: `UNIQUE (library_id, name_key)`.

`storage_root_id` lives on `instance` in 0.8, because one PRKS instance binds
one data root (#311 S8). When a deployment later wants per-Library roots, the
column moves to `libraries` in a forward migration; the storage key format is
unaffected.

### 6.3 IDs (PG7)

IDs are 32 upper-case hex characters from a UUID with a type
prefix (`backend/domain/entity_ids.py`), minted by the server or by the browser for
durable creates. They appear in URLs, workspace tabs, IndexedDB rows,
revision scopes and fixtures.

- **Recommendation:** store them as `text` with a per-table `CHECK
  (id ~ '^W-[0-9A-F]{32}$')`. The 8-hex legacy form is not accepted, because no
  pre-0.8 data is carried. The wire format, the client minting code and the
  scope format do not change.
- **Alternative:** store `uuid` and render the prefix at the API boundary.
  That saves about 20 bytes per key and makes joins on 16-byte values. At
  personal-library scale this is not measurable, and it adds a conversion in
  every query, fixture and sync scope. It can be revisited after 1.0 with
  measurements, as an internal change.
- Internal high-volume tables (jobs, sessions, sync-operation rows) use
  `uuidv7()` or the client's UUID; they are never shown as entity IDs.

### 6.4 Work, Manifestation, Asset (PG8)

The #60 model is the schema, with these mechanical changes, all permitted by
its compatibility note and by the clean start:

1. **Authority from the first row.** Bibliographic fields live on
   `manifestations`, file/source fields and annotation revisions on `assets`.
   `works` keeps only Work-owned state (canonical title, abstract, status,
   last opened, citation and primary pointers). There are no legacy columns to
   mirror. The legacy JSON shape is produced by
   `backend/domain/works/projection.py`, #60 D10's "maintained compatibility
   projection" moved out of the schema.
2. **Pointers are deferred composite foreign keys**, replacing the ten
   pointer, origin and retirement triggers, the retirement marker and its
   CHECK(0) guard table:

   ```sql
   CREATE TABLE prks.works (
     library_id text NOT NULL REFERENCES prks.libraries,
     id         text PRIMARY KEY CHECK (id ~ '^W-[0-9A-F]{32}$'),
     title      text NOT NULL,
     abstract   text,
     my_summary text,
     status     text NOT NULL DEFAULT 'Not Started' CHECK (status IN (…)),
     last_opened_at timestamptz,
     primary_manifestation_id  text NOT NULL,
     citation_manifestation_id text,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     UNIQUE (library_id, id),
     FOREIGN KEY (primary_manifestation_id, id)
       REFERENCES prks.manifestations (id, work_id) DEFERRABLE INITIALLY DEFERRED,
     FOREIGN KEY (citation_manifestation_id, id)
       REFERENCES prks.manifestations (id, work_id) DEFERRABLE INITIALLY DEFERRED
   );
   ```

   A Work and its first Manifestation are inserted in one transaction; the
   constraint is checked at COMMIT. "Every Work has exactly one primary
   Manifestation that it owns" is then a database fact. Moving a Manifestation
   to another Work fails at COMMIT unless the pointers moved too, which is the
   §4.1 behavior #60 specifies. The negative tests #60 lists for Slice A carry
   over as schema tests.
3. **`origin_work_id` is dropped.** It maps legacy Work-keyed operations to the
   backfilled Manifestation and Asset. With no legacy data and no legacy
   operations in flight across the cutover (§10.6), nothing can need it.
   Operations that address Manifestation- or Asset-owned state name those IDs.
4. **Asset bytes are immutable per storage key** (PG14, §11.2). The
   `content_generation` compare-and-set and the three-step NULL-hash protocol
   of #60 §9.4 become unnecessary: a rewrite produces a new key whose hash is
   computed before the row points at it. `content_sha256` is therefore never
   stale and is `NOT NULL` for managed files.
5. **Notes leave the `works` row.** `work_notes(library_id, work_id, kind
   CHECK (kind IN ('research','private')), body, updated_at, PRIMARY KEY
   (work_id, kind))`. Folder private notes stay a column on `folders`. This
   keeps large text out of the hot Work row and makes the note scopes
   independent rows, as the sync contract already treats them.

The remaining #60 entities (`manifestation_relations`,
`manifestation_identifiers` with `normalized` values, role scope by
Manifestation, `argument_sources` with its own row identity, `duplicate_decisions`,
`sync_work_lifecycle` for merges) are created as #60 specifies, with
`library_id` added. Features that #60 gates on later slices (a second Version
in the UI, merges) stay gated; the schema only stops being the obstacle.
`manifestation_credit_overrides` (#60 §7.2) is the exception: #60 needs it
only once `MERGE_WORKS` and `MOVE_MANIFESTATION` ship (#60 Slice K), so it
is not in the 0.8 schema, and Slice K adds it with its own migration.

### 6.5 Table inventory

`L` = library-scoped (has `library_id` and composite parent FKs).

| Family | Tables | Notes |
| --- | --- | --- |
| Instance and identity | `instance`, `users`, `libraries`, `library_memberships`, `devices`, `sessions`, `bootstrap_tokens`, `login_attempts`, `login_device_tokens` | New |
| Works | `works` L, `manifestations` L, `assets` L, `manifestation_relations` L, `manifestation_identifiers` L, `work_notes` L, `sync_work_lifecycle` L, `duplicate_decisions` L | §6.4; a citation import's key, per user, answers a retry with the first import's Works; `manifestation_credit_overrides` arrives with #60 Slice K, after 0.8 |
| Annotations | `annotations` L | `geometry jsonb`; `marked_text`, the text a highlight covers; primary key `(asset_id, id)` because the viewer mints the ID (global uniqueness of a client-minted viewer ID is not something PRKS controls) |
| Page labels | `asset_page_labels` L | One row per Asset (#446, §11.2 "Page labels"): the labels of the uploaded file, the user's mapping as `/PageLabels` ranges, its revision, and which revision the working bytes embed |
| Reading places | `reading_places` L | One row per member and Asset (#730): the page where the member stopped, and when. The newest place wins; a merge of Works moves it with its Asset; it is in a backup |
| Pictures | `picture_pages` L, `picture_regions` L, `place_links` L, `picture_texts` L, `iiif_sources` L, `iiif_pages` L, `picture_tours` L | One page row per picture of a Work (#2371): its place in the order, how it is turned, and its file name. A region is a marked part of one picture, with places in parts of its size, a number, a color and a comment. A region with a name is a place on a map (#2372); it can also be one point. A place link leads from it to one Work, Person, Concept or Research Project. Regions with one `place_id` are the same place on several maps, and each of them holds all links of the place. A text is what a user typed from one picture. A source whose pages stay at a library (#2373) has one row with the address of its manifest, the library and the terms, and one row for each page with its size there; the pictures are not stored until an editor saves a page. A tour (#2373) belongs to the Manifestation and has its steps in one JSON list: a page, a part of it, a title and a note. The scope `picture-tours` of `entity_revisions` counts the changes of all tours of a Work, so a page never takes an older answer. The tiles of the viewer are a cache of the server, made again when they are missing. All rows follow the Asset through a merge and are in a backup |
| Pinned places | `pin_lists` L | One row per member (#2388): the records at the top of the sidebar, in their order. A change names one record and has a key, so one that comes twice counts once. A record that is gone is left out, a merge moves the pin to the record that stays, and it is in a backup |
| Recordings | `recordings` L, `time_marks` L, `transcripts` L | What PRKS knows of a sound file or a video (#2370, #2369) besides its bytes: its length and sound shape, measured by a browser, its named moments, and what is said in it, as the parts of an added subtitle or text file. `recordings.changed_at` moves with every change of any of them, so a browser tells an older answer. The id of a deleted mark or transcript stays in `request_outcomes`, so a late request never makes it again. All follow the Asset through a merge and are in a backup |
| More files | `more_files` L | The names of the further files of a Work (#2376), each an Asset of the primary Manifestation with the role `attachment`. Use as main file changes the two roles and `manifestations.primary_asset_id`, so highlights, Passages and reading places stay with their Asset. `works.files_changed_at` moves with every change, so a browser tells an older answer, and a delete is refused when the files changed after the user saw them |
| Own activity | `recent_records` L, `recent_searches` L, `recent_activity` L | Per member (#2389): the last 30 opened files and Projects and the last 10 searches, for Search or jump. A record that is gone is left out, a member who keeps no searches has none, and no backup holds them |
| Passages | `passages` L | One row per source-anchored quotation (#50, `docs/passages.md`): written once but for `title`; belongs to its Asset and follows it through a Work merge; deleted with the Asset |
| People | `persons` L, `person_aliases` L, `roles` L, `person_groups` L, `person_group_members` L, `person_merges` L, `publishers` L, `publisher_aliases` L | Aliases become rows with keys; `roles` replaces the `rowid` tiebreak with an explicit identity `seq` (`ORDER BY order_index, seq`); publisher names and aliases share one `UNIQUE (library_id, key)` namespace through a `publisher_keys` table (§8.1); group names unique by identity key |
| Organization | `tags` L, `tag_aliases` L, `work_tags` L, `folders` L, `folder_files` L, `folder_tags` L, `playlists` L, `playlist_items` L, `saved_views` L, `sync_tag_lifecycle` L | `folders` identity is `UNIQUE NULLS NOT DISTINCT (library_id, parent_id, title_key)`, so root folders (`parent_id IS NULL`) share one scope; `folder_files` stays the scalar Work-to-folder membership table (`work-folder` in `docs/work-identity-model.md`), now with `UNIQUE (library_id, work_id)` so the one-folder-per-Work rule (I8) is a constraint; `playlist_items` keeps one playlist per Work; tag names and aliases share one `UNIQUE (library_id, key)` namespace through a `tag_keys` table (§8.1) |
| Research | `concepts` L, `concept_aliases` L, `concept_parents` L, `positions` L, `arguments` L, `argument_verdicts` (global seed), `argument_target_positions` L, `argument_target_arguments` L, `argument_sources` L | Concept name and alias keys share one `UNIQUE (library_id, key)` namespace through a `concept_keys` table, replacing the full Python scan |
| Notes | `notes` L, `note_templates` L | Free notes: a title and a Markdown text that belong to no Work. Templates: texts to start a note with, of one user of the Library (`docs/free-notes.md`) |
| Processing | `processing_items` L, `processing_item_drafts` L, `processing_item_roles` L, `processing_item_tags` L | §11.5: a managed upload queue. No path column: an item references one `asset-objects` key; the draft, its roles and tags are deleted at import, and the item stays as a lightweight imported marker |
| Settings | `library_settings` L, `instance_settings` | Split by scope (#612): which keys are Library-, instance- or account-scoped is decided with #612's configuration inventory |
| Sync | `entity_revisions` L, `sync_operations` L, `request_outcomes` L | §6.6; a keyed request is `committed` or `closed`, whichever is written first (`docs/mutation-coordinator-stall-design.md`) |
| Outside sources | `outbound_limits`, `outbound_places` | What each site permits to the whole server (`docs/sources.md`): instance state, in no backup. Where a PDF was saved from stands in `assets` (`origin_source`, `origin_ref`, `origin_url`, `origin_version`, `origin_rights`) |
| Dictionaries | `dictionaries`, `dictionary_entries`, `library_dictionaries` L | Public word lists (#2349), one copy for the installation: a Library adds or removes its use, and the last removal empties the partition of that language. Not in a backup, because an owner can download them again |
| Operations | `object_cleanup_claims`, `jobs`, `backup_runs`, `restore_runs`, `restore_run_objects`, `left_out_objects` L, `schema_migrations` | §11.3, §11.4, §12.1 |
| Derived (schema `derived`) | `work_search`, `asset_text`, `annotation_search`, `passage_search`, `concept_mentions`, `argument_mentions`, `note_links`, `work_note_state`, `free_notes` | §8; excluded from backup |

### 6.6 Revisions and the ledger

```sql
CREATE TABLE prks.entity_revisions (
  library_id text   NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  scope_type text   NOT NULL,
  scope_id   text   NOT NULL,          -- canonical JSON array text, unchanged format
  revision   bigint NOT NULL CHECK (revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (library_id, scope_type, scope_id)
);

CREATE TABLE prks.sync_operations (
  op_id          uuid PRIMARY KEY,
  library_id     text NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  device_id      uuid NOT NULL,
  user_id        text NOT NULL REFERENCES prks.users,
  operation_type text NOT NULL,
  entity_type    text NOT NULL,
  entity_id      text NOT NULL,
  request_sha256 bytea NOT NULL,
  status         text NOT NULL,
  http_status    smallint NOT NULL,
  result         jsonb NOT NULL,
  applied_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (user_id, device_id) REFERENCES prks.devices (user_id, id)
);
CREATE INDEX sync_operations_device ON prks.sync_operations (device_id, applied_at);
```

The scope ID keeps its canonical JSON text, because fixtures, the client's
expectations and #60's scope copies all use it, and a `text[]` would buy
nothing at this scale. Its `user_id` and
`device_id` references survive backup and restore through the identity mapping
in §11.4. Retention of `sync_operations` stays #66's decision;
the `applied_at` index makes bounded compaction possible later.

---

## 7. Transactions, locking, idempotency and concurrency

### 7.1 Isolation levels (PG12)

| Work | Isolation | Why |
| --- | --- | --- |
| Single-aggregate command (most durable operations, most REST mutations) that adds no rows to a peer table and updates none of its tie columns (below) | READ COMMITTED + `SELECT … FOR UPDATE` on the revision row(s) it decides on | The revision row is the conflict unit's natural lock; two writers of the same scope serialize, writers of different scopes do not. |
| Uniqueness decisions outside the peer tables (create or rename a concept, publisher or Person Group) | READ COMMITTED + unique index | The index is the arbiter; `23505` maps to the domain refusal. No check-then-insert race. |
| Multi-aggregate commands (merge tags, merge Works, bulk edits, delete Person with protections, restore commit) | SERIALIZABLE, retried up to 3 times on `40001`/`40P01` | Correctness across many rows without hand-ordered locks. Retry is safe because a command has no side effects outside its transaction (§5.2). |
| Queries and projections | REPEATABLE READ READ ONLY | One snapshot per response. |
| Workers | READ COMMITTED; claim with `FOR UPDATE SKIP LOCKED`; a handler that adds rows to a peer table declares SERIALIZABLE like a command (none does in 0.8) | §12.1 |

The isolation is declared by the command, and a test enumerates commands to
make sure each one declares it.

**Commands that add rows to what a SERIALIZABLE command reads are SERIALIZABLE too.**
PostgreSQL's serializable guarantee holds only among SERIALIZABLE
transactions. A READ COMMITTED writer can, for example, add a Work to the
source tag after a tag merge has read the source's links, and the merge
would then miss that Work instead of failing with `40001`.

What SSI has to catch is narrower than "any write". The merge locks its
own aggregate rows (`FOR UPDATE` on the tags, Works or Person it changes)
and rewrites every child row it read, so a concurrent update or delete of
any of those rows conflicts on the row at every isolation level, as for
bulk edits. The hazard is a row that **joins** a set the command read: an
`INSERT`, or an `UPDATE` of the column that ties a row to one of the
command's aggregates (a Manifestation moved onto the source Work). So each
multi-aggregate command declares its **peer tables**, the link and child
tables it reads as a set. Every command that can add a row to a peer table
runs SERIALIZABLE, with the same retry (the unique index stays the
arbiter for names, and `23505` still maps to the domain refusal). A
semantic operation (§7.3) that loses such a race on an index or key its
family names (`retry_constraints` in `backend/sync/families.py`) runs once
more instead: its first transaction aborted, so only the rerun, which sees
the winner, can ledger the refusal or the convergence.

| Command | Peer tables (sets it reads) | Commands that add rows to them, and so run SERIALIZABLE |
| --- | --- | --- |
| Tag merge | `work_tags`, `folder_tags`, `processing_item_tags`, `tag_aliases`, `tag_keys` | Add a tag to a Work (single or bulk), a folder or a Processing item draft; create a tag, rename it (new key), add an alias; tag merge itself. The merge locks the drafts that carry the source Tag before it locks the Tags, in the order a draft save takes them |
| Work merge | `manifestations`, `work_notes`, `work_tags`, `folder_files`, `playlist_items`, `roles`, `argument_sources`, `processing_items` (by `imported_work_id`), `research_project_links`, `place_links` | Create or move a Manifestation; create a Research Note; add a tag (as above); add a Work to a folder or playlist, or move it between them; add a role; add an argument source citing a Work or Manifestation (the merge re-points these, `docs/work-identity-model.md` §10.4); import a Processing item, which sets `imported_work_id` (the merge re-points it, or the source's `ON DELETE SET NULL` would turn the imported marker into one whose Work was deleted, §11.5); add a Research Project link, or a link of a place on a map (the source's `ON DELETE CASCADE` would drop it); Work merge itself. Assets and annotations hang off a Manifestation and move with it, so the merge does not read them as a set; `pdf.materialize` and annotation saves keep READ COMMITTED with their Asset row lock (§7.4) |
| Protected Person delete | `roles`, `person_group_members` | Add a role; add a Person to a group |
| Person merge | `roles`, `person_group_members`, `processing_item_roles`, `research_project_links` | Add a role; add a Person to a group; add a Research Project link; Person merge itself. A Processing draft save locks its item and holds its Persons `FOR KEY SHARE`, so the merge, which locks the items first and the Persons `FOR UPDATE`, waits for it |
| Bulk edits | none | Each item locks the revision row it decides on and rewrites only that row |
| Restore commit (R4) | none | R3's exclusive maintenance lock has drained every writer of the Library, and the committed maintenance flag refuses new ones until R4 commits (§11.4), so no concurrent writer exists |

Commands that only update aggregate rows, or only delete rows (a folder,
playlist or Person Group delete and the child rows it removes, every
`processing_items` delete and its draft, roles and tags), keep READ COMMITTED: a merge that read one of those
rows rewrites or deletes it too, so the two conflict on the row. The
isolation test fails if a command that inserts into a listed peer table,
or updates one of its tie columns, declares READ COMMITTED, and a new
multi-aggregate command must add its row here. Commands outside these
lists keep READ COMMITTED with the revision-row lock.

### 7.2 Revision protocol on PostgreSQL

```sql
-- inside a command transaction
INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision)
VALUES (%(lib)s, %(type)s, %(id)s, 0)
ON CONFLICT DO NOTHING;
SELECT revision FROM prks.entity_revisions
 WHERE library_id = %(lib)s AND scope_type = %(type)s AND scope_id = %(id)s
 FOR UPDATE;
-- decide (local-first-sync.md decision table) …
UPDATE prks.entity_revisions SET revision = revision + 1, updated_at = now()
 WHERE … RETURNING revision;
```

This keeps the decision table (current/stale/future base, same or
different value) and the per-scope conflict units. Writers of different scopes
do not serialize.

### 7.3 Idempotent operations

```sql
INSERT INTO prks.sync_operations (op_id, …, status, http_status, result)
VALUES (%(op)s, …, 'applying', 0, '{}')
ON CONFLICT (op_id) DO NOTHING
RETURNING op_id;
```

- If the insert returns a row, this transaction owns the operation. It runs
  the command's body on the same connection and updates the ledger row with
  the terminal result before COMMIT. A rollback removes the claim, so an
  exception is never ledgered.
- If it returns nothing, another transaction owns or owned the `op_id`. The
  unique index makes a concurrent duplicate **wait** until the first commits
  or rolls back. Then the handler reads the stored row: same request hash →
  replay the stored status and body; different hash → 409 `OP_ID_REUSE`.
- Dependencies (`depends_on`) are checked inside the same transaction.
- **Ledger before epoch.** An `op_id` already in the ledger replays its stored
  result whatever epoch it carries, because the restored state already
  contains its effect. Only an operation that would be *applied* now is
  compared with the Library's current epoch, and a mismatch is refused with
  409 `LIBRARY_EPOCH_CHANGED` without being ledgered (§11.4).
- The ledger row records `user_id` and `library_id`, and the device must
  belong to the authenticated user, so a replayed `op_id` from another account
  is `OP_ID_REUSE`, never a disclosure of another user's result.

### 7.4 Locks

| Need | PostgreSQL |
| --- | --- |
| Serialize all mutations | Not needed. Row locks and constraints serialize what conflicts. |
| Backup must not interleave with deletions of objects it is copying | Shared advisory lock `(library, 'objects')` held by backup; object cleanup takes it exclusively per batch (§11.3). DB consistency comes from the snapshot. |
| Restore exclusive | Committed `libraries.maintenance = 'restore'` plus the Library maintenance lock: every command takes it shared (try-lock) and re-reads the flag; restore takes it exclusive to drain in-flight writers before its one-transaction commit, which advances `libraries.epoch` to fence everything that started earlier (§11.4) |
| Reference check + delete of an object | `pg_advisory_xact_lock(hashtextextended('obj:'||name, 0))` + the same single transaction (`settle_claim_if_referenced`) |
| Materialization validate → replace → mark | `SELECT … FROM assets WHERE id = … FOR UPDATE` |
| Cleanup retry single runner | It is an instance job (`objects.cleanup`); one claimed at a time via a unique `singleton_key`, each claim settled under its Library's objects lock |
| Migrations single runner | `pg_advisory_lock` (§4.4) |

### 7.5 Process-local state, item by item (PG13)

| Item | Replacement |
| --- | --- |
| `LibraryAccessGate` | Deleted (#1331). §7.4: the per-Library maintenance lock and committed maintenance flag replace the gate's backup and restore modes; ordinary writers no longer serialize with each other |
| Save-confirm tokens | Deleted with `GET /api/works/:id/save-confirm` (#1331). Every save answers `200` only after its transaction committed, so the client's own answer is the confirmation; nothing is kept in process memory |
| `_PDF_MATERIALIZATION_LOCKS`, `_PDF_PATH_LOCKS` | Row lock and advisory lock (§7.4) |
| `_ready_backups` tokens | `backup_runs` rows with an opaque download token hash and expiry |
| Bound root, index singletons | Bound once per process at startup; the database pairing record decides validity (§11.1); no hot rebind across processes (#311 §12) |
| `root.lock` lease | Kept, but its meaning changes from "one process per root" to "one instance per root". Every process of the paired instance (`migrate`, `web`, `worker`, admin commands) takes the OS lock **shared**; relocation and the offline storage tools take it **exclusive**. The only marker writes made under the shared lock are bootstrap's one-time root claim (serialized by a separate, briefly held exclusive `root.claim` lock) and the start-generation bump and reconcile (§11.1). Format-2 restore does not: it writes new immutable keys into the live root while the application runs (§11.4). A process whose database names a different `storage_root_id` is refused before it touches the lock (§11.1). This is the PostgreSQL-era fencing that #311 §12 anticipates. The shared lock cannot tell two databases apart: a copy of the database carries the same `storage_root_id`, so a second instance started from a copy against the same root would pass the pairing check and share the lock. So at most one database ever runs against a root: once a copy (an upgraded cluster, a reloaded dump, a moved volume) has started against it, the database it came from is retired from that root, and the start generation refuses it if it is started there again (§11.1, §12.3, risk R20). Hot rebind stays a single-process capability and is unavailable while another process holds the shared lock. |
| Performance registry | Stays per process by design, labelled with process role (§12.4) |

### 7.6 Concurrency tests

New tests run two real connections against PostgreSQL and use barriers (or
`pg_sleep` inside a test-only hook) to force interleavings:

- same `op_id` submitted concurrently → exactly one ledger row, both
  responses identical;
- two commands on the same revision scope → one ACK, one `REVISION_CONFLICT`
  or convergent ACK per the decision table;
- create tag with case-variant Greek/Cyrillic names concurrently → one
  succeeds, one `NAME_TAKEN`;
- create tag "X" vs. adding alias "X" to another tag concurrently (and the
  same for publishers) → one succeeds, one `NAME_TAKEN`;
- cleanup claim settle vs. new reference adoption → never an unlinked
  referenced object;
- tag merge vs. concurrent `ADD_WORK_TAG` on the source → serialization retry
  then the documented outcome;
- pool exhaustion → 503, no hang.

---

## 8. Search, Unicode and indexing

### 8.1 Identity keys (PG9)

One function defines when two names are "the same name" for uniqueness:

```
identity_key(s) = casefold( collapse_whitespace( trim( NFC(s) ) ) )
```

- It is the Concept matching rule, extended to tags, tag
  aliases, publishers and their aliases, person groups, folders (per parent),
  Saved Views, Concepts and their aliases, and login names.
- It does **not** strip diacritics: "Résumé" and "Resume", or Serbian "ћ" and
  "ч", are different names. Diacritic-insensitivity belongs to search (§8.3).
- It does **not** apply NFKC: compatibility folding (ligatures, full-width
  forms, superscripts) is lossy and was never PRKS behavior. The maintainer
  confirmed this rule (§16, decision 3).
- **Where it runs.** In PostgreSQL as an `IMMUTABLE` SQL function
  `prks.identity_key(text)` built from `normalize(…, NFC)`, `regexp_replace`
  and `casefold(… COLLATE pg_unicode_fast)`, used in `GENERATED ALWAYS AS
  (…) STORED` key columns with unique indexes. In Python as
  `backend/domain/text_identity.py`, and in TypeScript for the browser's
  offline uniqueness checks. A shared vector file
  `tests/fixtures/text_identity_vectors.json` (Latin with diacritics,
  Greek with tonos and final sigma, Serbian Cyrillic and Latin, German ß,
  Turkish dotted/dotless i, combining sequences, astral characters) is run
  against all three implementations; any difference fails CI. This settles
  discussion #583's third class (normalized-identity drift).
- **One namespace, one index.** Where PRKS treats a name and its
  aliases as one namespace (a tag alias may not equal another tag's name,
  and the same for publishers and Concepts), separate unique indexes on
  `tags` and `tag_aliases` cannot keep that rule: under READ COMMITTED a
  concurrent `CREATE_TAG("X")` and an alias "X" write different tables and
  both commit. So each such namespace has one key table, `tag_keys`,
  `publisher_keys` and `concept_keys`, with `UNIQUE (library_id, key)` and
  the owning row's ID. Creating, renaming, aliasing or merging writes the
  key rows in the same transaction, and a collision on that index is
  `NAME_TAKEN`.
- **Immutability check.** The schema must keep the function
  `IMMUTABLE` under the database's builtin locale (the 18 docs make
  `casefold` depend on the collation; pinning `pg_unicode_fast` inside the
  function makes it independent of the column's collation). If it cannot, the
  fallback is application-computed key columns plus a `CHECK (name_key =
  prks.identity_key(name))` validated by the same vectors.

### 8.2 Collation (PG10)

- `CREATE DATABASE … LOCALE_PROVIDER builtin BUILTIN_LOCALE 'PG_UNICODE_FAST'
  TEMPLATE template0`. Sorting by code point and full Unicode case mapping
  are both stable across operating-system and ICU upgrades, so a container
  base-image upgrade can never silently corrupt a text index, which is a
  well-known failure mode of glibc collations.
- User-facing alphabetical order (tags, people, folders, file titles) is
  applied with an explicit `COLLATE prks.name_order` in those `ORDER BY`
  clauses. It is the root collation of Unicode with numbers compared as
  numbers (`und-u-kn`), so “Chapter 2” comes before “Chapter 10”. The browser
  sorts with the same rules through `prksCompareNames`
  (`frontend/js/name-order.js`), online and offline;
  `tests/fixtures/name_order.json` is one list that both must sort alike. No column and no index uses
  this collation, so an ICU upgrade can never corrupt an index.
- Testing and Compose databases are created by PRKS tooling with these
  options, so tests and production cannot differ by host locale.

### 8.3 Full-text search (PG11)

**Text search configuration.**

```sql
CREATE TEXT SEARCH DICTIONARY prks.search_unaccent
  (TEMPLATE = ext.unaccent, RULES = 'unaccent');   -- or 'prks_unaccent_v<N>', below
CREATE TEXT SEARCH CONFIGURATION prks.prks_search (COPY = pg_catalog.simple);
ALTER TEXT SEARCH CONFIGURATION prks.prks_search
  ALTER MAPPING FOR hword, hword_part, word, numword, numhword, hword_numpart
  WITH prks.search_unaccent, simple;
```

Every token type that can hold a non-ASCII letter is mapped, those that mix
letters and digits included, so `cafe2026` finds `café2026`. Each of a Work's
weighted inputs (title; people and author text; details; abstract; summary;
Research Note) contributes only its first 50000 characters to its `doc`: PostgreSQL refuses a `tsvector` over 1 MB, and a longer note
would otherwise fail the command that saved it. The full text stays in
`text_norm`, which the infix fallback searches.

- **Case folding before the configuration.** The `simple` dictionary only
  lowercases, which keeps Greek final `ς` and medial `σ` (and similar pairs)
  apart. Every text indexed with this configuration, in `derived.work_search`
  and `derived.asset_text` alike, is passed as `to_tsvector('prks.prks_search',
  prks.search_words(t))`, and query tokens pass through `prks.search_fold`
  (`casefold(normalize(t, NFC) COLLATE pg_unicode_fast)`, then the Serbian
  letters below), never by Python's
  `str.casefold`. Indexed and queried lexemes therefore use one Unicode
  implementation, PostgreSQL's, whatever Python version PRKS runs on, and
  the folding check (§8.6) covers both sides.
- **No stemming.** The library is multilingual (English, Greek, Serbian
  Cyrillic and Latin, German, French, …), Works rarely declare a language,
  and PRKS never stemmed. Prefix matching (`'term':*`) covers most
  inflection needs. Per-language
  stemming can be evaluated later per Manifestation `language`.
- **Serbian letters.** `prks.search_fold` also writes the letters of the
  Serbian Cyrillic alphabet in Latin, so "svest" finds "Свест" and the other
  way round. Other Cyrillic letters (й, ы, я, …) stay. The apostrophes
  ’, ‘ and ʼ become '. "ђ" becomes "đ", and
  "đ" has two spellings: "d" (from `unaccent`) and "dj" (`prks.search_dj`).
  The indexed side stores both: `prks.search_words` adds the "dj" spelling of
  each word with a "đ", for `doc` and `text_norm`; `prks.search_spellings`
  adds a second line, for `title_norm`, `people_norm` and the publisher and
  author filters. In a query each word with a "đ" searches both
  spellings on its own (`prks.tsquery_word`). "Djordje" and
  "Dorde" therefore find "Đorđe", and "Đorđe" finds "Djordje". A text
  without these letters is indexed and found as before. The in-page filters
  compare the same way (`tests/pg/test_name_filter_key.py`).
- **`unaccent`** folds diacritics in *search only*, so "cevapi" finds
  "ćevapi" and "Σωκράτης" is found by "σωκρατης". The default `unaccent`
  rules must be checked against the parity vectors for Greek tonos and
  dialytika, and for Cyrillic letters whose diacritic is part of the letter
  (й, ё, ћ, ђ). Both the configuration and `prks.search_norm` use the one
  dictionary `prks.search_unaccent`, so the rules are chosen in one place.
  While the defaults pass, it uses upstream `unaccent` rules and Compose
  runs stock `postgres:18`. Where the defaults are wrong for PRKS (for
  example folding й to и), PRKS ships `prks_unaccent_v<N>.rules` (§16,
  decision 4). PostgreSQL reads rules only from the server's
  `$SHAREDIR/tsearch_data/`, so the file goes in a PRKS database image
  built `FROM postgres:18` that copies it there. Compose, the CI service and
  `scripts/test-postgres` then use that image, and the baseline sets
  `RULES = 'prks_unaccent_v<N>'`. A rules change ships as a new file name,
  never an edit in place, so the dictionary's rules name identifies the
  rules (§8.6). A database image without the named file fails the
  dictionary's first use loudly instead of folding with other rules.
- **Limits.** A query holds at most 500 characters and 100 tokens, and
  punctuation splits one token into at most 50 pieces. Past a limit,
  `GET /api/search` answers `400` (`QUERY_TOO_LONG` or
  `QUERY_TOO_COMPLEX`). PostgreSQL matches the pieces of a token as one
  phrase, one stack level for each piece, and ranking weighs every found
  Work against every token.
- **Python only splits the query.** It splits on whitespace, `-` and `_`,
  drops empty pieces, and does nothing else: no `.lower()`, no NFC, no
  `\w` filter (Python's `\w` does not match combining marks, so filtering
  in Python turned a decomposed "й" into "и" before SQL could recompose
  it). The tokens are bound as a `text[]` parameter, and
  every Unicode step happens in SQL. The FTS query is
  `to_tsquery('prks.prks_search', (SELECT string_agg(prks.tsquery_prefix(
  prks.search_fold(t)), ' & ')
  FROM unnest($tokens) AS t))`, where `prks.tsquery_prefix(f) = '''' ||
  replace(replace(f, '\', '\\'), '''', '''''') || ''':*'` quotes the
  operand by `tsquery`'s own rules. `quote_literal` is not used: it follows
  SQL string-constant rules and returns `E'…'` for a token containing a
  backslash, and `to_tsquery` would read that `E` as a lexeme. The
  configuration's parser discards punctuation inside the quoted operand as
  it does on the indexed side. Raw query text is never interpolated into
  `to_tsquery` syntax unquoted.

**Search documents** live in `derived.work_search`:

```sql
CREATE TABLE derived.work_search (
  library_id text NOT NULL,
  work_id    text PRIMARY KEY,
  doc        tsvector NOT NULL,      -- title A, people/author text B, details, abstract and summary C, notes D
  title_norm text NOT NULL,          -- search_spellings(title) for trigram matching
  people_norm text NOT NULL,
  details_norm text NOT NULL,        -- search_spellings(work_details): journal, publisher, place, year, ISBN, DOI, archive, collection, Tags, names and comments of regions
  text_norm  text NOT NULL,          -- search_norm(search_words(title, author text, details, abstract, summary, notes))
  phrases    text NOT NULL,          -- the words of each input in order, one line per input
  updated_at timestamptz NOT NULL
);
CREATE INDEX work_search_doc  ON derived.work_search USING gin (doc);
CREATE INDEX work_search_trgm ON derived.work_search USING gin (title_norm ext.gin_trgm_ops, people_norm ext.gin_trgm_ops);
CREATE INDEX work_search_text_trgm ON derived.work_search USING gin (text_norm ext.gin_trgm_ops);
```

- Every command that changes an input of a Work's row (its title, author
  text, details, abstract, summary or notes, the name of a person linked to it, or a
  Tag it has) refreshes
  that row **in the same transaction**, so metadata search is never stale,
  This is the one place where a
  command writes `derived`. The row is still derived: `prks admin
  rebuild-derived` recomputes it, and restore does not carry it.
- **One refresh path.** Commands, the rebuild and the repair job all write
  `work_search` only through `refresh_work_search(work_ids)`, which
  runs these steps in the caller's transaction:
  1. `SELECT … FROM works … FOR KEY SHARE` locks the given Works that
     still exist, in `id` order, and deletes the `work_search` rows of
     any given id whose Work is gone;
  2. `INSERT … ON CONFLICT DO NOTHING` creates any missing row for the
     Works locked in step 1, never for a Work that is gone;
  3. `SELECT … FOR UPDATE` locks those rows in `work_id` order;
  4. one `UPDATE … FROM` recomputes them from the canonical tables.

  `DELETE_WORK` deletes the `works` row and then that Work's `work_search`
  row in its transaction. The key-share lock orders
  the two: a delete that starts first makes step 1 wait and then skip
  the Work, and a refresh that locks first makes the delete wait until
  the refresh has committed its row, which the delete then removes. So a refresh whose id list still
  names a deleted Work (a rename fan-out, a late rebuild batch, the repair
  job) never recreates its row.

  Under READ COMMITTED the step-4 statement takes its snapshot after the
  locks are granted. So it sees every transaction that refreshed these
  rows before it, and any transaction that changes their inputs later
  waits at step 3 and recomputes after it commits. A stale projection can
  therefore never overwrite a newer one, whichever writer is slower. A
  SERIALIZABLE command that meets a concurrent refresh gets `40001` and
  is retried (§7.1).
- **Fan-out inputs.** A person's name feeds the row of every Work linked
  to that person, and a command that changes it picks those Works from
  its own snapshot, so the `work_search` row lock alone cannot order it
  against a command that links the person to another Work at the same
  time. The `persons` row is the meeting point: a command that links or
  unlinks a person and a Work takes `FOR SHARE` on that person's row
  before it refreshes, and a command that changes a person's searchable
  name (rename, merge) takes `FOR UPDATE` on every affected person row
  before it collects the linked Works. Whichever runs second either waits
  and then reads the other's committed links or name (READ COMMITTED), or
  gets `40001` and is retried (SERIALIZABLE), so every linked Work ends
  with the new name. The `tags` row orders a Tag's alias change, merge and
  delete against a new link in the same way.
- **Bangs.** `!a`, `!y`, `!j`, `!t`, `!n`, `!pdf`, `!s`, `!format` and `!type`
  limit the search to the text after them (`backend/domain/search/bangs.py`).
  Each is a query of its own over the same folded text, and the Works of all
  of them are intersected with the Works of the free text, whose order stays.
- **Phrases.** Words in quotation marks are found only in this order and as
  whole words. Every word of the query still finds and ranks the candidates;
  then `phrases` must hold each phrase (`prks.phrase_patterns`). Python only
  finds the pairs of marks. Case, accents, punctuation and line breaks do not
  count, and no phrase runs from one input into the next. A phrase reads `dj` as
  `d`, so each `đ` in it is found in either spelling. A word that a PDF
  breaks at a line end is put together first (`prks.search_unbroken`), and the
  lines around it are kept as written too, for a compound. A
  `tsvector` position ends at 16383, so it cannot decide a phrase in a long PDF.
- **Where a result matched.** `GET /api/search` names, for each Work, the
  fields that hold the words and phrases its title and credits do not (`matches`).
  A field holds them as the search finds them (`prks.search_holds`).
- The words of annotations and Passages live in
  `derived.annotation_search` and `derived.passage_search`: the folded text,
  and the hash of the text it was folded from. They are a cache for
  `GET /api/highlights`: a reader takes a row only while its hash fits the
  stored text, and folds the text itself where it does not, so an old or
  missing row costs time and never a result. The command that changes a comment, a
  marked text, a quote or a title writes the row in its own transaction
  (`annotations.search_words.refresh`), and a foreign key deletes it with its
  annotation or Passage. A phrase in quotation marks decides on the stored texts
  (`prks.phrase_patterns`), and only of the rows that hold all its words. It
  stands in the marked text or in the comment and never runs from one into the
  other. `matching` in `features/highlights/model.ts` is the same rule without a
  connection.
- PDF text lives in `derived.asset_text(asset_id, content_sha256,
  extractor_version, status, truncated, text, doc tsvector, phrases)`, filled by the
  `text.extract` job (§12.1). It is keyed by Asset and by the content hash, so
  a new working object (PG14) is a new extraction, and a stale row can never
  be served for new bytes. `text.extract` locks the Asset row `FOR SHARE`
  before it writes, and writes nothing when the Asset is gone or its
  current `content_sha256` is no longer the one it extracted. In the same
  transaction that changes the Asset row, an Asset delete then removes
  that Asset's `asset_text` rows, and a content replace removes its rows
  for any other `content_sha256`.
  The share lock orders them as in `refresh_work_search` (§8.3): a delete or
  replace that starts first makes the extraction wait and then write
  nothing, and an extraction that locks first commits its row before the
  delete or replace removes it. So a stale extraction never leaves a row
  behind.
  The text of an e-book is read by the same job in a restricted child, with
  one part for each section of its spine. A Markdown or plain text file is
  decoded in the job itself (`backend/media/text_file.py`): there is no
  structure to parse.
  The text of a sound file or a video is the text of its transcripts (`prks.transcripts`),
  in the same table under the hash of the file. Every change of a
  transcript queues `text.extract`, which locks the Asset row
  `FOR NO KEY UPDATE` and reads the transcripts again, so the last job writes
  what the last change kept. `matches` names it `transcript`, not `pdf`.
  The text of a source of pictures is what users typed from its pages
  (`prks.picture_texts`), in their order, under the hash of the first page and
  with the same job. `matches` names it `transcription`.
- The text under a highlight (`annotations.marked_text`, #2332) is content of
  the annotation, in backups too: once the PDF is replaced nothing can read it
  again. The `annotations.read_text` job reads it at the stored rectangles and
  notes the document in `marked_sha256`. It takes the same share lock and skips
  a mark that moved since the read. It moves no revision, so it never conflicts
  with an edit (`backend/domain/annotations/marked_text.py`).
- **Ranking** (#638). The found set is the union of FTS hits, the
  title/abstract substring, the per-token fallback and people; it is ordered
  by one score. Each token weighs the best field it matches in,
  counted once however often it repeats there, from a title prefix (1.0)
  down to a substring in the infix text (0.15). The score is the mean over
  the tokens, plus a trigram similarity boost of the displayed title
  against the whole query. A `ts_rank_cd` density term (normalization 32)
  only breaks ties between equal scores. Counting a
  field once is what stops a note that repeats a word from outranking a
  title. Plain `ts_rank_cd` sums repetitions, and the before/after results
  showed that. The weights are listed in `backend/domain/search/queries.py`.
  They are measured on the synthetic multilingual corpus in
  `tests/pg/search_corpus.py` with `python -m tests.pg.search_ranking`,
  and the order on that corpus is pinned in
  `tests/pg/search_ranking_baseline.json`. Parity with the recorded SQLite
  answers covers the found set only.
- **Substring and fuzzy** (`pg_trgm`) replace every `LOWER(…) LIKE` path,
  including author and publisher filters, with Unicode-correct folding via
  `prks.search_norm(s) = ext.unaccent('prks.search_unaccent'::regdictionary,
  prks.search_fold(s))`, an `IMMUTABLE` SQL
  function that uses the same dictionary, `prks.search_unaccent`, as the
  text search configuration. Like `identity_key` and the
  FTS path, it pins `casefold` to `pg_unicode_fast`, so a bound token and a
  stored column fold identically whatever their collation. Naming the
  dictionary removes the `search_path` lookup, but both forms of `unaccent`
  are `STABLE`, and the result still depends on the rules files the server
  reads from disk. So `IMMUTABLE` here is a promise PRKS makes, not
  something the schema can derive from the functions it calls. The promise is
  safe for two reasons. First, the rules are fixed per image. Second,
  nothing indexes the function's output: the `*_norm` columns are plain
  columns that commands and `rebuild-derived` write by calling the same
  function, never generated columns or expression indexes. The schema
  snapshot test asserts the second point through `pg_depend`: no index
  expression or column default depends on `prks.search_norm`. When the
  rules do change, the folding check in §8.6 rebuilds everything that was
  folded with the old ones.
- **Both sides of a substring match are normalized in SQL.** Python never
  folds the query, and every predicate is `<column> LIKE '%' ||
  prks.like_escape(<needle>) || '%' ESCAPE '\'` with the query bound as a
  parameter. The needle has two shapes:
  - **Free-text tokens** (the infix fallback on `text_norm` and the
    primary-Manifestation title and abstract match) use
    `prks.search_token($tok) = regexp_replace(prks.search_norm($tok),
    '[[:punct:]]+', '', 'g')`, which drops punctuation after folding. A token left empty is skipped. A token
    with punctuation, such as "O'Reilly", is still found through FTS,
    whose parser splits it the same way on both sides.
  - **Whole-string filters** (author and publisher filters, and the linked
    people substring on `people_norm`) use `prks.search_norm` of the whole
    trimmed string, which keeps punctuation. The stored `*_norm` columns keep punctuation too, so "O'Reilly"
    matches "O'Reilly Media". These paths have no FTS fallback, so
    stripping punctuation on the query side alone would drop such Works.

  `like_escape` escapes `\`, `%` and `_` *after* normalization, so a
  character that folds into one of them stays literal. Python never
  reproduces `unaccent`, so the stored and queried sides cannot drift.
- **Infix fallback kept.** `doc` matches prefixes only, so it cannot find
  "state" inside "understatement". The per-token fallback matches any
  infix across the displayed title, author text, abstract (the primary
  Manifestation's when present) and notes. `text_norm` is `search_norm` of
  that same text, and the fallback is the substring predicate above, per
  token, on `text_norm`'s trigram index. So abstracts and notes keep infix
  matching, now diacritic-insensitive too.

### 8.4 Research index and graph

`derived.note_links` holds the links of each Research Note to Works and
Persons as written: an id, or a lower-case name. The same reindex writes it.
`backend/domain/research/note_links.py` decides at read time what a name
opens, because a new title or Person name in the Library can change that.
`GET /api/works/{id}/note-mentions` and `GET /api/persons/{id}/note-mentions`
answer the notes that link to a record, with `pending` while a reindex of the
Library waits.

`derived.concept_mentions`, `derived.argument_mentions` and
`derived.work_note_state(work_id, content_hash)` move into PostgreSQL
unchanged in meaning. A Research Note command enqueues `research.reindex_work`
in its transaction; the ACK does not wait for the reindex. The client already treats
the Research-ACK fence as "Concept/Argument/Graph views may refresh", so it
waits for the job through the existing `research_refs`/state endpoints, which
now report `pending` until the job completes. `research.reindex_work`
first takes `pg_advisory_xact_lock` on the Work's reindex key, then reads
the Work's note `FOR SHARE` and writes its mentions and `work_note_state`
in that one transaction. The per-Work lock serializes reindexes of the
Work even when it has no note yet (a `FOR SHARE` on an absent row locks
nothing), and every read follows the lock under READ COMMITTED, so each
reindex sees every note commit before it. A note command enqueues its
reindex in the transaction that writes the note, so that job can only
run after the note is committed, and whichever reindex of the Work runs
last reads the latest note, whatever order duplicate jobs run in; the
`FOR SHARE` makes a note command that replaces the note mid-reindex wait
until that reindex commits. After the lock it also reads the Work row; if
the Work no longer exists, it deletes that Work's mention and
`work_note_state` rows and writes nothing. A Work delete enqueues
`research.reindex_work` for the Work in its transaction, so a reindex always runs after the delete commits and
removes whatever an earlier reindex of that Work wrote, and any stale job
that runs later finds the Work gone and writes nothing. The rule "the derived index is never
authority for destructive mutation" is unchanged.

Concept resolution uses the `concept_keys` unique index instead of scanning
every Concept in Python. A command that gives a Concept a name or alias, or
takes one away, enqueues the reindex of each Research Note that names that key.
It finds them without a new index: it parses only the notes already indexed as
naming the Concept, and the notes with more references than indexed mentions,
where a name resolves to nothing. Such a command and a reindex exclude each
other through the Library's Concept key lock.

`derived.free_notes` holds, for each free note (`prks.notes`), the folded
title and text and the links as written. Unlike a Research Note, a free note
has no reindex job: the command that writes the note writes this row in the
same transaction (`backend/domain/notes/index.py`), so the row never waits.
The reads of Concepts, Arguments, Works and Persons add these links to the
mentions of the Research Notes.

### 8.5 Saved Views

Definitions stay structured columns re-run through the search service, never
stored results, never executable rules. Only their persistence and name
uniqueness change (identity key per Library).

### 8.6 Rebuild and verification

`prks admin rebuild-derived [--library L] [--only search|text|research|notes]`
recomputes the `derived` schema, as a job with progress, while ordinary
commands keep running. It never truncates a table that commands also
write:

- **search**: walks the Library's Works in `work_id` order, in batches of
  a few hundred, each batch one short READ COMMITTED transaction that calls
  `refresh_work_search` (§8.3) and stores the last `work_id` in the job's
  payload. A final transaction deletes `work_search` rows whose Work no
  longer exists; a later refresh cannot recreate them, because it never
  inserts a row for a Work that is gone (§8.3). A Work created during the
  rebuild gets its row from its own create command.
- **text**: keeps extracted text. It recomputes `asset_text.doc` with one
  `UPDATE` per batch whose new value is computed from the same row's
  stored `text`, so a concurrent `text.extract` that rewrites the row is
  re-read before the update applies. It extracts again only where a row is
  missing or not current (`CURRENT_ROW` in `backend/domain/search/text.py`:
  another `content_sha256`, or an older `extractor_version` that can hold a
  wrong truncated flag), and does so itself through the `text.extract` write path of
  §8.3 (the Asset `FOR SHARE`, nothing written when the Asset is gone or
  its hash changed), storing its last `asset_id` in the job's payload; it
  completes only after those extractions finish. A PDF that cannot be
  extracted (corrupt, encrypted, unreadable) is an outcome, not a failure:
  its row is written with a failed `status`, and the cursor moves
  past it. Only a transaction or infrastructure error (a lock timeout, a
  lost connection, an unavailable extractor) fails the rebuild, which
  resumes from the stored cursor. A final transaction deletes `asset_text` rows whose Asset no
  longer exists or whose `content_sha256` is no longer the Asset's, and a
  later `text.extract` cannot recreate them (§8.3, PDF text). It also reads the
  text under the marks that miss it (`annotations.read_text`, §8.3), and folds
  the words of annotations and Passages again.
- **research**: walks the Library's Works in `work_id` order and runs the
  `research.reindex_work` transaction (§8.4: the per-Work lock, the
  gone-Work check, the note `FOR SHARE`) for each Work itself, one short
  transaction per Work, storing the last `work_id` in the job's payload.
  So mentions are written only by that one transaction, and the rebuild
  completes only after every Work has been reindexed; a Work whose reindex
  fails fails the rebuild, which resumes from the stored `work_id`.
  A final transaction deletes `concept_mentions`, `argument_mentions`,
  `note_links` and `work_note_state` rows whose Work no longer exists, as search does. A
  reindex that runs after that delete (a note command's job) cannot
  recreate them, because a reindex whose Work is gone writes nothing
  (§8.4).
- **notes**: walks the Library's free notes in `id` order and writes the
  `free_notes` row of each note again. A final transaction deletes the rows
  whose note no longer exists.

Every batch recomputes from the canonical rows current when it runs, so a
rebuild is idempotent and safe to retry: an interrupted run resumes from
the stored `work_id`, or starts over, and either way leaves only rows that
match committed data. It runs automatically after restore and is the
documented step after a PostgreSQL major upgrade. Normal startup never runs
a full verification; a cheap consistency count (`works` without
`work_search` rows, or `work_search` rows without a Work) schedules a
repair job (`search.repair`), which uses the same refresh path.

**Consistency check.** `prks admin check-consistency [--library L]` reads one
`REPEATABLE READ READ ONLY` snapshot per Library
(`backend/domain/maintenance/consistency.py`) and, without `--library`, the
presence of the stored files of every Library. It repairs and deletes
nothing. It does not bump the start generation and writes no file in the
data root: when the last start did not finish its marker write, it refuses
(`start_not_finished`), and when the root has no lock file, it refuses
(`lock_file_missing`). It prints counts by invariant, never Library content.
A finding is *confirmed*, or *pending* when a job of the Library's current
epoch that can still run corrects it: `research.reindex_work` for that Work,
a `search.repair` that has not ended that step (its payload names the
steps that ended), a `derived.rebuild` that has not ended that scope and whose
cursor has not passed the row, or a rebuild of the search and text scopes
whose next start walks each of its scopes again: a queued one, or one whose
lease ended, that kept another folding. A job with no attempt left and no
live lease corrects nothing, and a folding that is due with no such rebuild
makes nothing pending. The invariants:

- the Works rules of `backend/domain/works/integrity.py`;
- `merged_work_id_live`: a Work id recorded as merged away is a live Work;
- `search_row_missing`, `search_row_orphaned`, and `search_row_stale` (a
  `work_search` row that differs from what `refresh_work_search` writes
  now; the check and the refresh read the same source query);
- `asset_text_orphaned`;
- `research_index_orphaned` and `research_index_stale` (the note fence of
  §8.4);
- `note_row_orphaned` and `note_row_stale` (a `free_notes` row whose note is
  gone, or a note without a row or with the search text of another text).

The command exits 1 when a finding is confirmed, a stored file is missing or
a part could not be read, and 0 otherwise. `rebuild-derived` corrects the
derived findings. The cross-feature tests assert the same report after
every operation (`tests/pg/library_invariants.py`).

**Folding check.** `doc` vectors, `asset_text.doc` and the `*_norm` columns
all fold through the same `unaccent` rules and the server's Unicode tables,
and either can change without touching the stored values. PRKS can point
`prks.search_unaccent` at a new rules file (the R12 mitigation), or a new
database image can bring a PostgreSQL release whose upstream
`unaccent.rules` or Unicode data differ. Stored values would then keep the
old folding while new rows and query
tokens use the new one, and searches would silently miss existing Works.

- The current folding is the rules name of `prks.search_unaccent`
  (`pg_ts_dict.dictinitoption`) plus `server_version_num`. Both are
  readable without privileges, so there is no probe of the server's files.
- `libraries.search_folding` records the folding of the Library's last
  **completed** search and text rebuild, not a requested one. The folding
  rebuild is a `derived.rebuild` job with scope `search,text`. It, and any
  `derived.rebuild` whose scope covers both (restore's included), captures
  the current folding when it starts and records it in its job row's
  payload. A resumed run whose recorded folding is no longer the current
  one discards its progress and walks every scope again under the current
  folding, so batches done under the old folding are never kept. Its final transaction, fenced by
  `library_epoch` like every job transaction (§12.1), stores that value.
  A failed or cancelled run stores nothing. Creating a Library stores the
  current folding (there is nothing to fold yet), and R4 sets the column
  to `NULL` because it deletes the Library's `derived` rows (§11.4).
- When `web` or `worker` starts, for each Library whose `search_folding`
  differs from the current folding, one transaction locks the `libraries`
  row `FOR UPDATE` and enqueues the folding rebuild. The only rebuild that
  suppresses it is a `derived.rebuild` whose scope covers **both** search
  and text, the same condition under which a rebuild stores the value, and
  that will store the current folding: a queued one (it captures the
  folding when it starts, and a stale resume starts over), or a running one
  whose recorded folding equals the current one or that has not recorded
  one yet. A search-only rebuild, or a running one that captured an
  older folding, does not suppress it. So a rebuild that failed, or was
  cancelled before it finished, is enqueued again on the next start, and
  two processes starting together enqueue it once.
- The database can be upgraded or restarted under running processes,
  whose pools simply reconnect. So the check also runs on every worker's
  idle tick (the embedded one included), at most once a minute: one catalog
  query reads the current folding, and the check above runs when it
  differs from the folding that worker last checked.
- `derived.rebuild` jobs use `dedupe_key = <library_id>:<scope>`, with
  the scope set sorted (`research,search,text` for a full rebuild), and
  `singleton_key = derived:<library_id>`. So a queued search-only rebuild
  never takes the folding rebuild's `jobs_dedupe` slot (§12.1), and two
  scopes of one Library still never run at the same time.
- Until the rebuild finishes, existing Works can be missed, and its
  progress shows like any rebuild. A PostgreSQL major upgrade now triggers
  the search rebuild by itself; a minor release costs one search rebuild
  that keeps the extracted text.

### 8.7 Parity tests

| Case | Expectation |
| --- | --- |
| Greek title "Πολιτεία", query "πολιτεια" / "ΠΟΛΙΤΕΙΑ" / "Πολιτ" | found (case, tonos, prefix) |
| Final sigma "Σωκράτης" vs "σωκρατησ" | found |
| Serbian Cyrillic "Држава" and Latin "Država", query "drzava" or "држава" | both found |
| "Đorđe", "Ђорђе" and "Djordje", query "Djordje" or "Đorđe" | all found; "Dorde" finds the first two |
| "ćevapi" / "cevapi" | found both ways in search; distinct as tag names |
| Tag "Λόγος" then create "ΛΌΓΟΣ" | `NAME_TAKEN` |
| Tag "Résumé" then create "Resume" | allowed (distinct identity) |
| German "Straße" vs "STRASSE" | equal identity key (full case folding) |
| Turkish "İ" | documented behavior, pinned by vectors |
| PDF text in Greek | found by unaccented, lower-case prefix query |
| PDF text "Σωκράτης", query "ΣΩΚΡΑΤΗΣ" / "σωκρατησ" | found through `asset_text` FTS alone (no trigram fallback) |
| Publisher filter "lumière" on "Éditions Lumière" | found (replaces the ASCII-only pin in `test_publisher_catalog_queries.py`) |
| Abstract "understatement", query "state" | found through the infix fallback (`text_norm`) |
| Notes "Trešnja", query "šnja" or "snja"; title "Σωκράτης", query "ωκράτ" | found (both sides normalized by `prks.search_norm` in SQL) |
| Query token containing `%` or `_`, or one that folds into them | never acts as a wildcard (split or dropped as punctuation; `like_escape` covers anything left) |
| Publisher filter "O'Reilly" on "O'Reilly Media"; author filter "D'Arcy" on author text "D'Arcy, J." | found (whole-string filters keep punctuation on both sides) |
| Query `a\b O'Reilly state` | the `tsquery` holds only `a`, `b`, `o`, `reilly` and `state` prefixes (no stray `e` from an `E'…'` literal); a Work titled "O'Reilly state" is found |
| NFD query "й", "Trešnja" or "İstanbul" | same results as the NFC query, through FTS and through the infix fallback (Python never lowercases or filters characters) |

---

## 9. Users, Libraries, authentication and authorization

### 9.1 Model

- **Instance** (one row): installation identity, setup state (#612 Phase B),
  storage pairing, testing flag.
- **User**: an account, one person across every Library. Bootstrap creates
  the first owner; the Library owner creates more (`/api/members`), each
  without a password until its holder spends a one-time setup code
  (`prks.account_setup_codes`). `disabled_at` turns an account off in every
  Library.
- **Library**: the ownership and authorization boundary for all research
  data. Bootstrap creates one personal Library.
- **LibraryMembership**: `(library, user, role)` with `owner`, `editor` or
  `reader`. `backend/domain/identity/members.py` owns every change: the
  owner's `/api/members` commands act on their own Library only, and the
  host operator's `prks admin` membership commands are the recovery path.
  A Library keeps at least one owner who can sign in. A change that shrinks access
  (demotion, removal, disable) revokes the affected sessions in its own
  transaction; changes of one Library run one at a time under the Library
  row lock (`docs/login-security.md` "Accounts and members").
- **Device**: `(user, device_id)`, where `device_id` is the browser's
  client-generated ID. A user's first sync operation from a `device_id`
  registers that user's device, so the same `device_id` under another user is
  a different device: no user can claim or block another's. Sync identity,
  never authentication (`local-first-sync.md`).
- **Actor attribution**: every sync-ledger row and every job records
  `user_id`; history (#57) will build on that rather than on IP or device.

### 9.2 Bootstrap (server side of #612)

1. `prks migrate` creates the schema. The instance row does not exist yet:
   setup state is `unconfigured`.
2. `prks admin bootstrap` (headless) or the first-run flow (#612 Phase C)
   needs a **one-time bootstrap token**, stored hashed in `bootstrap_tokens`
   with an expiry. It never goes through application logging: `prks admin
   bootstrap` prints it to its own terminal, a first run without a terminal
   writes it to an owner-only (`0600`) file in the configuration directory,
   outside the data root, and names that file in the log; automated installs
   supply it via `PRKS_BOOTSTRAP_TOKEN_FILE`. Without it, no setup
   endpoint does anything.
3. Bootstrap claims the root before it marks setup `ready`, in three
   steps that a retry resumes from wherever a crash stopped them (§11.1,
   "Root claim"): it commits the instance row in setup state
   `bootstrapping` (with the bound root's `storage_root_id` and
   `start_generation` 1), then writes the instance's `id` and generation 1
   into the root marker, then one SERIALIZABLE transaction creates the
   owner user, the Library and the membership and marks setup `ready`.
   Repeating it is a no-op that returns the existing state, so a retried
   or double-submitted request cannot create a second owner or Library.
4. Once `ready`, every bootstrap endpoint answers 409 and the token is
   consumed. A later browser visit cannot take over the instance.

A restored library never triggers bootstrap: restore requires an
authenticated owner of a `ready` instance (§11.4).

### 9.3 Authentication

- Password login with **Argon2id** (`argon2-cffi`, library defaults, tuned
  once on the target hardware and recorded in docs) and constant-time failure
  paths, behind an attempt limiter stored in PostgreSQL:
  `login_attempts(key text PRIMARY KEY, attempts int, window_start
  timestamptz)`. The limiter follows the OWASP device-cookie pattern, so a
  guessing campaign cannot lock the owner out of a browser they have signed
  in from before:
  - **Known login device.** A successful password login sets a
    `prks_login_device` cookie (256-bit random token, `HttpOnly`,
    `SameSite=Strict`, `Path=/`, one year; `__Host-` prefix and `Secure`
    on HTTPS; only the sign-in handler reads it) and
    stores its SHA-256 in `login_device_tokens(token_sha256 bytea PRIMARY
    KEY, user_id, name, created_at, last_used_at)`; each success rotates it
    and keeps the user's own name for the device. A
    login that presents a valid token for the account it names is counted
    only under `dev:<token hash>` (5 attempts per window), and the
    account-wide limit never blocks it.
  - **Any other login** is counted under `acct:<login_key>` (5 attempts per
    window, across all addresses) and `ip:<address>` (20 per window). The
    address is the peer, or the forwarded one only from
    `PRKS_TRUSTED_PROXIES`; an IPv6 address is keyed by its `/64`, an IPv4
    address whole.
  - **Counted before the password check.** Before any Argon2 call, one
    statement per key, committed on its own, does `INSERT … ON CONFLICT (key)
    DO UPDATE SET attempts = CASE WHEN window_start <= now() - <window> THEN 1
    ELSE attempts + 1 END, window_start = CASE … END RETURNING attempts`. If a
    returned count exceeds its limit, login answers 429 with `Retry-After`
    until that window ends, without checking the password. Concurrent
    requests therefore cannot all pass a stale count. Only a successful
    password check resets the row that gated the request (`dev:` or `acct:`;
    never `ip:`).
  - **Operator unlock.** `prks admin unlock-login <login>` on the host
    deletes that account's `acct:` row, for an owner signing in from a new
    browser while the account-wide limit is tripped.
  - Window 15 minutes and all limits configurable. The hourly
    `sessions.prune` job deletes windows that started more than 1 day ago
    (the longest window a setting allows) and device tokens older than a year.
- **Passkey second step** (#1782; `docs/login-security.md` "Passkeys"). A
  right password stores a waiting sign-in in `pending_sign_ins(token_sha256
  bytea PRIMARY KEY, user_id, challenge, password_hash, gating_key,
  device_sha256, created_at, expires_at)`, five minutes, and sets the
  `prks_sign_in` cookie. `POST /api/login/passkey` or `/api/login/recovery`
  deletes the row first, then checks the WebAuthn assertion against
  `passkeys(user_id, credential_id UNIQUE, public_key, sign_count, name)` or
  spends one of the account's `recovery_codes(user_id, code_sha256)`. Only
  that final step resets the limiter key, replaces the login device and
  creates the session. The first passkey is registered only while a
  one-time code (`account_setup_codes.passkey_challenge`) is spent.
- Sessions: 256-bit random token in an `HttpOnly`, `SameSite=Strict`,
  `Path=/` cookie; `__Host-` prefix and `Secure` whenever the request is
  HTTPS. The database stores only the SHA-256 of the token. Sliding idle
  expiry (default 1 hour) under a maximum lifetime from sign-in (default 24
  hours), the NIST SP 800-63B-4 AAL2 values; both configurable down only. The cookie is set once, at
  sign-in, to the maximum lifetime; renewal never sets it. A user lists
  their live sessions and ends one or all others after the current password
  (`/api/account/sessions`). Explicit sign-out and
  `prks admin end-sessions` revoke rows.
- **CSRF**: `SameSite=Strict` plus the existing Origin check, hardened: on
  every `/api/` mutation, require a matching `Origin` or `Sec-Fetch-Site:
  same-origin`; accept `https` origins when `PRKS_PUBLIC_ORIGIN` is set; never
  derive the expected origin from `X-Forwarded-*` unless
  `PRKS_TRUSTED_PROXIES` lists the peer.
- **Loopback developer mode.** `--testing` and an explicit
  `PRKS_AUTH=loopback-owner` (refused unless bound to a loopback address)
  sign every request in as the owner, so E2E and local development stay
  simple. It is never the default for Compose.
- API tokens for non-browser clients (MCP, capture, Android) are a later
  #46/#47 item; the `sessions` table is shaped so a token is another row kind.
- **401 handling in the browser** (new rule, §10.4).

### 9.4 Authorization

- Every command takes a `RequestContext(user_id, library_id, device_id,
  source)` and calls `authorize(tx, ctx, capability)` before any write.
  Contexts come only from trust boundaries: an HTTP request's from a session
  resolved server-side from its cookie, a job's from its `prks.jobs` row,
  and the admin source only from the host admin CLI. `authorize()` re-reads
  the session, membership and user rows (or the job row) itself, so a context
  naming no live session has no authority; no module the web process imports
  builds an admin context (a test traces the served import graph).
  Capabilities in 0.8: `READ_LIBRARY`, `KEEP_OWN_STATE` (rows of the
  member alone, such as a reading place), `EDIT_LIBRARY`, `ADMIN_LIBRARY`
  (backup, restore, settings), `ADMIN_INSTANCE`. Role → capability is a table
  in code.
- Reads are authorized against the current membership, not the session
  alone. Session resolution joins the session to its `library_memberships`
  row on every request and takes the role from that row, so a role change
  applies to the next request, and every query calls `authorize(tx, ctx,
  READ_LIBRARY)` like commands do. A session references its membership
  (§6.2), so removing a membership deletes that user's sessions for the
  Library.
- Every query filters by `ctx.library_id`; composite FKs make it impossible
  to reach another Library through a join. A test creates two Libraries
  and asserts that no API route returns or mutates the other's data (§13.3).
- **Row-level security (#1601)** backs the explicit checks. Every table
  with a `library_id` column has `ENABLE` and `FORCE ROW LEVEL SECURITY` and
  one policy, `library_isolation` (`800_library_isolation.sql`): a row is
  visible and writable when its `library_id` equals the transaction-local
  `prks.library_id`, or when the transaction-local `prks.scope` is
  `instance`. A transaction that sets neither sees no rows and can write
  none; rows with a NULL `library_id` (instance jobs, instance object
  claims) are visible only in instance scope. A wrong or missing predicate
  in a Library command therefore stays inside that Library.
  - Two roles, neither with `SUPERUSER` or `BYPASSRLS`. The schema owner
    owns the database, the schemas, every table, policy and function; only
    `migrate` connects as it, and `FORCE` binds it too. The runtime role
    that `web`, `worker` and the admin commands connect as is a member of
    the `NOLOGIN` group `prks_runtime` and owns nothing. The schema files
    grant `prks_runtime` usage of the schemas, `SELECT`, `INSERT`, `UPDATE`
    and `DELETE` on the tables, sequence usage and only `SELECT` on
    `prks.schema_migrations` (`850_runtime_privileges.sql`). Without
    ownership the runtime role cannot turn off or alter row-level security,
    change a policy, run DDL in the `prks` schemas or write the migration
    ledger (`tests/pg/test_runtime_privileges.py`). `CONNECT` and `TEMPORARY` on
    the database are revoked from `PUBLIC` and granted to the runtime login.
  - Restore stages rows in a `restore_<run>` schema per run. The runtime
    role cannot create schemas, so two `SECURITY DEFINER` functions owned by
    the schema owner, `prks.create_restore_staging(run)` and
    `prks.drop_restore_staging(run)`, create and drop exactly that schema
    with a fixed `search_path`, and grant `prks_runtime` `USAGE` and
    `CREATE` on it. The runtime role creates its staging tables there, and
    nowhere else. Only `prks_runtime` may execute them.
  - Every process refuses to start as a superuser or `BYPASSRLS` role, or
    when the role, database or connection string sets `prks.scope` or
    `prks.library_id` for the session (`refuse_privileged_role`). The
    runtime start check also refuses a role that is a member of the
    database owner or of the owner of any PRKS schema, table or function,
    that may `CREATE` in the database, or that is not a member of
    `prks_runtime` (`refuse_schema_owner`). It reads effective privileges,
    so a grant from any source counts: the role also MUST NOT create
    objects in a PRKS schema, write `prks.schema_migrations` (a column
    grant counts), or hold `TRUNCATE`, `REFERENCES`, `TRIGGER` or
    `MAINTAIN` on a PRKS table (predefined roles such as `pg_maintain` and
    `pg_write_all_data` included). Both checks cover the login and every
    role it inherits, can select with `SET ROLE` or administers (ADMIN
    option: it can grant that role to itself), and a
    session whose active role differs from its login is refused. A `--testing` process that applies the
    schema or resets the instance first proves, read-only, that its owner
    and runtime URLs reach the same running database as two different
    roles: same system identifier and database oid, and an advisory lock
    the owner session holds blocks the runtime session, which a physical
    copy cannot fake. It runs the testing proof as the owner
    (`prove_testing_pair`). `migrate` refuses a role that
    is not a member of the database owner, and a database without
    `prks_runtime` (`require_schema_owner`).
  - Both settings are written only by `backend/db/library_isolation.py`
    (check_invariants `INV-RLS-001`). `enter_library(tx, library_id)` is
    called by `LibraryScope` for every Library command and query, and by
    backup and the search rebuild. `enter_instance_scope(tx, reason)` widens
    one block of one transaction and restores the previous scope after it;
    its `InstanceScope` reasons are session resolution, identity bootstrap,
    the job queue, object claims, retired Work ids, sync `op_id`s (global
    keys), backup bookkeeping and restore.
    `tests/pg/test_library_isolation.py` allowlists each
    calling module with the reasons it may use, so a new caller is a
    reviewed change.
  - Cost: each scanned row of a Library table is also checked against the
    policy, which reads each setting once per statement (a scalar
    subquery). Every statement still names `library_id`, so plans keep
    their indexes, and a request runs the same number of statements. With
    two Libraries of 5,000 Works each, the catalogue and any-mode search
    statements took about 9% more server time (14% with a plain
    `current_setting` in the policy), within the run-to-run spread of the
    request times; the read profile (`scripts/test-postgres --profile`)
    moved by about as much.
- **API shape (#45).** 0.8 keeps current paths; the Library comes from the
  session. The versioned API decides whether `/api/v1/libraries/{id}/…`
  becomes explicit before multi-Library UI exists.

---

## 10. Browser save, sync and offline under a central server

### 10.1 What stays exactly as it is

- The operation envelope, the 50 registered operations, their conflict units
  and scope types, the decision table, ACK shapes and protocol-terminal codes.
- `scope_busy` and the per-field `expected` op-id compare-and-set. Both are
  client-side guarantees enforced inside IndexedDB transactions; the server
  never emits `scope_busy` and does not need to.
- The #465 save invariant: an editor never reports saved while its body is
  newer than the acknowledged or durably retained body, and a newer body that
  cannot be submitted because an earlier save is in flight remains
  represented and retries. The #465 regression tests are kept.
- The #466 recovery layer: `prks-editor-recovery-v2:<scope>` stays its own database,
  separate from the queue and the cache; a draft is cleared only by an exact
  acknowledgement of the same generation and body, proven equality, explicit
  discard, or a confirmed deletion seen by this device; nothing is deleted by
  age. A central server does not replace it, because keystrokes that never
  left the browser are on no server.
- The revisions-only state endpoints (`/notes-state`, `/sync-state`, …) and
  their ETags, which recovery uses to prove a draft's base before restoring.

### 10.2 What moves on the server

- One command transaction with the `op_id` claim (§7.3) and per-scope row
  locks (§7.2).
- Thin handlers in `backend/sync/handlers/` call the same domain command as
  the REST route.
- Reindex and delete cleanup are jobs enqueued in the same transaction
  (§12.1).
- Database errors map through §5.4.
- A device is keyed by the authenticated user and its `device_id`; ledger
  rows carry user, device and Library. An `op_id` is global: one another
  user or Library already holds is `OP_ID_REUSE`.

### 10.3 Browser store scoping (discussion #551)

All three IndexedDB databases and the PDF cache are currently origin-wide and
carry no user, Library or server identity. With accounts that would offer one
account's queued intents or recovered drafts to another. Recommendation:

- **Scope key** = `(instance_id, library_id, user_id)`, delivered by a new
  `GET /api/session` response after sign-in.
- **Queue and cache** (`prks-local-v1`, `prks-offline-v1`, `prks-pdf-v1`):
  per-scope database names (`prks-local-v2:<scope-hash>`). A different scope
  never opens them. Pending rows of another scope stay where they are and are
  delivered when that account signs in again in this browser.
- **Recovery** (`prks-editor-recovery-v2:<scope>`): per-scope names, like the
  queue and the cache, not one database with a scope field. The database and
  every other name recovery uses carry the scope key: the localStorage
  emergency copies, quota reservations, closed-page records, superseded and
  deleted-Work marks, the sessionStorage runtime and closed-page keys, the
  BroadcastChannel and the Web Locks (`frontend-app/src/lifecycle/editor-recovery/schema.ts`,
  `recoveryNames`). Another account never opens, lists, merges or releases
  them. A page binds its scope when its recovery runtime is created and keeps
  it for its life; without a confirmed scope recovery stores nothing (fail
  closed). On sign-out, expiry or an account switch, nothing is deleted,
  unless the user signs out with removal (below).
- **Workspace layouts** (`prks.workspace.v1:<scope>` and the other autosave
  keys, `prks-workspaces-v1:<scope>`, channel `prks-workspaces:<scope>`): per
  scope like recovery. The layout is restored while the page loads, before
  the session read answers, so the name uses the last confirmed scope that
  `browser-scope.js` copies to `localStorage` (`prksLastConfirmedScopeKey()`).
  A page without one restores and stores nothing until it binds a scope.
  Until the session read confirms the scope, a page writes nothing and opens
  no database. A page that restored another account's layouts reloads once
  it binds, and the reload in that tab does not restore that account again.
  A retired scope stops every read and write (`workspace-persistence.js`,
  DESIGN.md "Workspace persistence").
- **Device trust** (#1784, E3). Each account that signs in records a
  trusted or a shared device in the scope record's database
  (`device:<scope>`; no record is shared). Loopback-owner mode is trusted.
  On a shared device an offline start binds no scope, sign-out is the
  removal below, and a start whose session read answers 401 removes every
  shared scope's offline cache, PDF caches and autosaved layout
  (`prksRemoveScopeStores` with `keepDurable`) and keeps its queue,
  recovery copies and saved workspaces (an owner's `durableNames`). The
  record stays, so each later signed-out start cleans again: a tab still
  open on the ended session can write its layout after a cleanup. It goes
  only when a sign-out removes all the account's data, and a later sign-in
  replaces it with that sign-in's choice.
- **Sign out and remove this account's data** (Settings > Account, #1784).
  The browser scope removes every store of the scope once the sign-out
  retired it (`prksRemoveScopeStores`): the queue and cache databases, the
  PDF caches of every epoch, and the names each other owner lists
  (`prksEditorRecovery.storedNames`, `prksWorkspaceStoredNames`,
  `prksResearchGraphStoredNames`), and the
  tab's names that hold routes it visited (`prksNavigationStoredNames`): these
  are named by no account, and the reload after a removal keeps the tab. The names
  come from their owners, never from a match on the key. A missing owner,
  a database another tab keeps open, or a failed call is reported as kept,
  never as removed. This page's recovery writers stop first
  (`prksEditorRecovery.retirement`); while one still retries, recovery is
  kept. Once every owner's writers stopped, the removal first counts up
  the scope's removal generation in localStorage
  (`prksScopeRemovalGeneration`, `prks.scope.removed.v1:<scope key>`),
  then deletes. Recovery writers of other tabs retire on the broadcast and
  are not waited for. Each page's recovery reads the generation when it
  starts, and again before and after every write: once a higher one is
  stored, a write retried after the removal stores nothing, also after the
  account signed in again, and one that landed as the removal began is
  taken back (its emergency key and the draft it stored are deleted; a
  later session's drafts in the same database stay). A page of a later
  session starts with the higher generation and writes. The
  generation's `storage` event stops those writers and their leave guard
  at once, and the page deletes its own emergency key and reservation:
  another tab's localStorage can show the generation only after the
  emergency copy written at the sign-out broadcast passed its check, so
  the removing tab's sweep can miss that key. A generation the browser refuses to store is reported as kept.
  It holds a count under the scope key, never content, and stays in the
  browser. Before it, Settings shows the counts of unsent changes
  (queued, and kept for review after a restore) and recovery copies
  (unknown counts as unsent), so the user sends, copies or deletes them on
  purpose.
- **Pre-0.8 data in the browser.** Pre-1.0 PRKS keeps no compatibility with
  unscoped browser data (#629): the 0.8 client never
  reads `prks-local-v1`, `prks-offline-v1`, `prks-pdf-v1` or
  `prks-editor-recovery-v1` and their localStorage keys, never replays or
  migrates them, and never deletes them.

### 10.4 New client rules under authentication

- **401/403 are not terminal.** An expired session must pause the sync
  runtime and keep every row and draft, then resume after sign-in. The
  transport classifies `401`, `403` with `code: "AUTH_REQUIRED"`, `503`
  and network errors as "hold".
- **Library mismatch** (an operation whose ledger Library differs from the
  session's) is answered `409 LIBRARY_MISMATCH` and held, never applied to the
  session's Library.
- **Library epoch.** `GET /api/session`, every state endpoint and every
  ETag carry the Library's `epoch` (§11.4). Each queued intent records the
  epoch it was created under, and each recovery draft records the epoch of
  the base it proved. When the client sees a newer epoch (on startup, on
  resume, in a response header, or from a 409 `LIBRARY_EPOCH_CHANGED`), the
  sync runtime stops delivering older-epoch rows and moves them, with their
  text, to the review-only "unsent changes from before this library was
  restored" list in Settings → Diagnostics: copy-out and explicit discard,
  never automatic deletion or re-submission. Each row is sent under the
  epoch it records, never under a later one. A page keeps the epoch it
  loaded: after a restore its mutations are refused and it queues nothing
  new until a reload. Drafts
  whose base belongs to an older epoch become unproven-base drafts: shown for
  review, never auto-restored or auto-adopted, exactly as #489 treats unknown
  owners. Cached bodies of an older epoch are invalidated, since an ETag of
  the old epoch never validates against the new one. A revision number alone
  is never taken as proof of a base across epochs, because a restored older
  snapshot can reach the same number again with different content.
- The service worker caches no more authenticated API responses than before
  accounts existed, and the scoped PDF cache is cleared from the scope's
  perspective on sign-out only if the user asks (Settings > Account **Sign
  out and remove this account's data**, §10.3).

### 10.5 Reassessment that is deliberately postponed

#310 asks whether every client needs the full offline queue under a central
server. This design keeps it for 0.8 and 0.9, because it is the tested
mechanism behind acknowledged writes, and because changing it at the same
time as the database would remove the safety net while the ground moves. The
reassessment is a separate decision after 0.8, with evidence from the
PostgreSQL deployment: which families need offline intent, which can become
plain online commands with idempotency keys, and what ledger retention (#66)
then allows.

### 10.6 Cutover rule for in-flight browser state

Because pre-0.8 data is not carried (PG2), the switch to PostgreSQL bumped the sync
protocol's server identity (instance ID). A browser holding operations for a
different instance never sends them; §10.3 handles their text. This is what
lets the schema drop `origin_work_id` and legacy operation mappings (§6.4).

---

## 11. Managed files, storage pairing, backup and restore

### 11.1 Database ↔ data-root pairing

- `instance.storage_root_id` records the root the database belongs to.
  Startup reads the root marker (#311 §7.1) and refuses to serve when the IDs
  differ, naming both, never "fixing" either side.
- A data root whose marker names no instance, is at start generation 0
  (or has no such field) and holds no stored objects, with an empty
  database, is "new installation": bootstrap claims it (§9.2, "Root claim"
  below). Bootstrap refuses any other root, because a marker that names
  another instance, a marker above generation 0, or a non-empty object
  store means an earlier database has already claimed or run against it
  (for example after `docker compose down -v` or a lost database volume,
  which keep the `./data` bind mount). The new Library would reference none of those
  objects, and the first orphan sweep (§11.2) would delete them. The
  refusal says the root belongs to an earlier database and points to
  whole-instance disaster recovery (database and root restored together,
  §11.4) or to a new data root plus a format-2 restore.
- A database that is `ready` with a root that has no marker is refused; a
  root is never adopted by a non-empty database.
- Testing databases (`instance.testing = true`) are refused by a non-testing
  process and vice versa, like storage testing containment.
- **Start generation.** `instance.start_generation` and a
  `start_generation` field in the root marker (absent counts as 0) count
  the starts of the database that runs against the root. The marker also
  records `instance_id`, the `instance.id` of the database that claimed
  the root (absent means unclaimed). A copy of a database carries the same
  `instance.id`, so the field tells independently bootstrapped databases
  apart, never a copy from its original (risk R20). Each bump and the claim
  also draw a random `start_token`, stored in `instance.start_token` and
  in the marker, and the database keeps the token its last bump replaced
  in `instance.prev_start_token`. A generation number alone does not say
  which database reached it: two copies that each bump from the same
  generation reach the same number with different tokens.
  - **Start check.** Every process (`migrate`, `web`, `worker`, admin
    commands) runs the same check under the shared `root.lock` before it
    serves, schedules work or changes data. With setup `ready`:
    1. A marker whose `instance_id` is absent or differs from
       `instance.id` is refused, naming both: the root is unclaimed or
       belongs to another database.
    2. A database whose generation is **behind** the marker's is refused:
       another database has run against this root since (§12.3).
    3. A database **exactly one ahead** of the marker, whose
       `prev_start_token` equals the marker's token, is reconciled before
       anything else: the process writes the database's generation and
       token into the marker and reads it back. A marker it cannot write,
       or that reads back different, refuses the start. This is the state
       a crash between the two writes of a bump leaves behind, so no
       process ever serves while the marker lags. Any other database
       ahead of the marker is refused.
    4. Equal generations with equal tokens pass. Equal generations with
       different tokens are refused: another database reached this
       generation separately (for example the old cluster restarted after
       its copy's `migrate` crashed between its two writes, then the copy
       started again).
  - **Bump.** Every process that serves, schedules work or changes data
    (`migrate`, `web`, `worker` and data-changing admin commands; a
    read-only admin command only checks) bumps once at start, right after
    its start check passes and before it does anything else: it sets both
    generations to the database's plus one with a new token, the database
    first (moving its old token to `prev_start_token`), committed, then
    the marker. A crash between the two leaves the database ahead, and the
    next start of any process reconciles it (step 3) before serving.
    Bumping on every start, not only in the migration runner, is what
    makes the token meaningful: an old database brought back through a
    plain `web` or `worker` restart (`docker compose restart`, a manual
    `prks worker`) moves the marker past a copy whose bump crashed, so
    that copy is then refused at step 4 instead of being reconciled at
    step 3. The cost is one marker write per process start. The runner's
    schema work never reads or writes the root: the check and the bump
    run after it, from the identity code
    (`backend/domain/identity/root_pairing.py`). A process that
    started while setup was `unconfigured` or `bootstrapping` does no work
    until it sees setup become `ready` (a `worker` checks on its idle
    poll, and claims no job before then), and then runs the start check
    and bump exactly as at a start before its first job or non-setup
    request. The one process that performed the claim (the first-run
    `web` that served the bootstrap request, or `prks admin bootstrap`)
    counts the claim as its bump and does not bump again when it marks
    setup `ready`.
  - **Root claim (first boot).** Before bootstrap there is no `instance`
    row (§9.2), so the runner applies the schema and neither compares nor
    bumps, and every other process skips the check, while setup is
    `unconfigured` or `bootstrapping`. Bootstrap then claims the root in
    three steps, each durable before the next starts:
    1. If no instance row exists, one transaction checks that the root
       is a new installation (above), creates the instance row with a new
       `id`, the root's `storage_root_id`, `start_generation` 1, a new
       `start_token` and setup `bootstrapping`, and commits. If a
       `bootstrapping` row already exists, this step creates nothing: the
       retry reuses its `id` and token only if the bound root's
       `storage_root_id` equals the row's, and is refused otherwise, so
       one bootstrapping database never claims a second root (a retry or a
       concurrent request configured with another root). Step 2's check
       is then the guard, because after a crash past step 2 the root is no
       longer a new installation.
    2. `claim_root(root, instance_id, shared_lease)` takes the root's
       **claim lock** exclusive (an OS lock on a dedicated `root.claim`
       file beside `root.lock`, held only for this step), re-reads the
       marker and accepts exactly two states: unclaimed at generation 0
       with no stored objects (it then writes `instance_id`,
       `start_generation` 1 and the instance's token), or already naming
       this `instance_id` at generation 1 with this token and no stored
       objects (a retry, which writes nothing). It replaces the marker
       atomically, reads it back and releases the lock. Any other marker refuses bootstrap; in
       particular a marker naming this `instance_id` above generation 1,
       or a root holding objects, means the root has moved on without
       this database (a copy taken while it was still bootstrapping), and
       the claim never lowers a generation. A copy retried before its
       original has bumped or stored anything cannot be told from a
       retry; that is a concurrent copy (risk R20).
    3. The bootstrap transaction (§9.2 step 3) marks setup `ready`.

    A crash after step 1 leaves a `bootstrapping` row and an unclaimed
    marker; retrying bootstrap resumes at step 2. A crash after step 2
    leaves a claimed marker that names this database; the retry resumes
    at step 3. While setup is `unconfigured` or `bootstrapping`, `web`
    serves only the setup endpoints and no other process does any work.
    A second empty database pointed at the root after step 2 (a recreated
    volume, a wrong connection string) finds the marker naming another
    instance and is refused, even though no object has been written yet.
    Two empty databases bootstrapping against one root at the same moment
    both pass step 1, but the claim lock serializes step 2: the first
    claim commits to the marker before the second re-reads it, so the
    second finds another `instance_id` and is refused. The claim lock is
    held only for that one read-check-write-read, and nothing else takes
    it.
  - **Lock mode.** The claim, the bump and the reconcile run under the
    **shared** `root.lock`, because Compose runs the new `migrate` while
    the previous `web` and `worker` still hold it shared, and a manual
    `prks migrate` meets a running stack the same way. This amends #311's
    rule that only the exclusive lease holder writes the marker, for
    `instance_id`, `start_generation` and `start_token` only: `claim_root` writes `instance_id` once (never
    changing a value already there), and
    `bump_start_generation(root, shared_lease, expected, to)` only moves
    the marker from the `expected` generation and token to the next
    generation and its token, and is a no-op when the marker already
    holds `to`. Both re-read the marker, change nothing else and
    replace it atomically (`replace_file_atomically`); `write_marker`
    keeps requiring the exclusive lease for every other change.
  - **Serialization.** The claim lock serializes root claims (above). A
    session-level `pg_advisory_lock` on the **start key** (one fixed key,
    distinct from the runner's schema lock), held across the start check,
    the database commit and the marker write, serializes the checks and
    bumps of every process of one database, so `web` and `worker`
    starting together bump one after the other. Like the runner (§4.4),
    every process takes it on a **dedicated connection** opened for the
    start, never a pooled one, with its own bounded wait (`lock_timeout`
    of 60 s, not the pool's 5 s; a start that times out stays not ready
    and retries). The connection releases the lock with
    `pg_advisory_unlock` in a `finally` and is then closed on every path,
    including a refused start and a marker write that fails, so a process
    left not ready never holds the start key.
  - **Relocation and teardown (amends #311 §4, §8 and §12).** The pairing
    fields belong to the root, so relocation carries them like
    `storage_root_id`: the destination marker that P1 constructs copies
    `instance_id`, `start_generation` and `start_token` from the source
    marker, and P6 activates it unchanged. Relocation holds `root.lock`
    exclusive, so no claim or bump runs between the copy and the
    activation, and the relocated root passes the start check of the
    database it belongs to. The claim lock file lives beside `root.lock`
    (`.prks-maintenance/root.claim`) and is inventoried with it: it is
    durable operational state, a lone `root.claim` counts as preflight
    scaffold exactly as a lone `root.lock` does, and teardown and P10
    cleanup remove it with `root.lock`. Unlinking it there is safe:
    every claim runs under the shared `root.lock`, which the exclusive
    holder excludes. Relocation and the offline storage tools hold the lock
    exclusive, so they never meet a claim or a bump. Two different
    databases writing at once is the concurrent-copy case: the atomic
    replace keeps the marker whole (the last writer wins), and that case
    stays risk R20.

  So an old cluster started again after its copy has run (a reverted image
  tag, a reattached volume) is refused before it touches the root.
  The generation counts **starts**, not writes: it refuses a copy taken
  before the last start whose marker write completed, never one taken
  after it. A database that keeps serving after that point (no process
  restarted, or a manual `prks migrate` whose marker write failed while
  the running `web` and `worker` carried on) moves past every copy taken
  in between without the marker recording it, and such a copy started
  later passes. Start-generation fencing therefore does **not** guarantee
  that every stale database copy is detected. That is the accepted copy
  limitation (risk R20, covering
  sequential use of stale copies as well as concurrent copies), not a gap
  in the reconcile: the next start of the real database reconciles or
  bumps the marker, and PRKS adds no running-process recheck, heartbeat
  or write-time fencing to close it.
- PostgreSQL's data directory is **never** inside the PRKS data root
  (#311 §9.1). Compose uses a separate named volume.
- **Restore keeps the pairing.** A format-2 restore replaces one Library's
  rows and writes its objects into the instance's current root, so
  `instance.storage_root_id` never changes. The #311 §7.1 sentence that
  restore "rewrites the database's expected `storage_root_id`" describes a
  restore that replaces both halves at once; in PRKS that is only the
  operator's whole-instance disaster recovery (§11.4), which restores a
  database and its root together and so restores a matching pair.

### 11.2 Object lifecycle (PG14)

Every managed file goes through `StorageBackend` (#311 Phase B).

- **Ingest**: stream to a freshly minted key with exclusive create, hash while
  writing (`ingest_sha256` of the raw stream), fsync per `fs_durability`, then
  (for PDFs) linearize into a **second** new key whose hash becomes
  `content_sha256`. Then one transaction adopts the keys (below) and inserts
  the Asset pointing at the working key (and optionally the source key). A
  crash before COMMIT leaves an unreferenced object, collected by the orphan
  sweep. A new PDF comes in only as a Processing upload (§11.5), also from
  New File: it writes only the source key, is not linearized, and its key is
  adopted by the Processing item, then by the Asset its import creates.
- **Rewrite** (annotation materialization, re-linearization, replace): write
  the new bytes to a new key, then one transaction locks the Asset row,
  checks the revision it materialized, adopts the new key (below), switches
  `storage_locator` and
  `content_sha256`, and records a cleanup claim for the old key in the same
  transaction. No object is ever modified in place. The object a rewrite
  replaces becomes `source_locator` while it is still the upload itself, so
  the pristine bytes are kept.
- **Page labels** (#446). A page label is the identifier printed on a page;
  the page index stays the only coordinate for navigation, annotations and
  viewer state. `asset_page_labels` holds an Asset's mapping as PDF
  `/PageLabels` ranges and is what readers see. The labels of the uploaded
  file are read from its pristine bytes and kept beside the user's mapping,
  so "the PDF's own labels" is always available. Every save queues the
  write into the working bytes; there is no opt-out. Without a mapping of the
  user's, the working bytes hold the upload's own rules exactly: the limits
  of a row (range count, prefix length) apply to the user's mapping and to
  what readers see, never to a file's own labels. The `pdf.page_labels` job
  is a rewrite: it writes the mapping into a copy of the working bytes with
  PyMuPDF, stores it like an upload (hashed, linearized) and commits under
  the Work and Asset locks only when the Asset still names the object it
  read and the row still has the revision it read; otherwise it claims its
  keys and runs again. Every committed change enqueues its own job; none is
  coalesced into a queued one, which could finish on committed state before
  the change commits. The row
  records the revision and the `content_sha256` it wrote; any other writer
  of the working bytes (an annotation materialization) changes the hash and
  enqueues the job, which marks the row when the new bytes still hold the
  labels and writes them when they do not. An Asset without a row gets one
  in that writer's transaction, with the upload's labels not yet read, so
  its new bytes are never taken to hold them unchecked. A replacement drops
  the row unless the user chose to keep a mapping. The replacement reads the
  new document's page count and labels before its command, and the command
  stores them and drops the ranges the new document has no page for, so no
  later replacement brings them back. A mapping is not kept for a file that
  cannot be read as a PDF (`PAGE_LABELS_UNREADABLE`). A save names the
  `document_version` it read with its revision, so a mapping read from the
  replaced file is refused. The row travels in a backup, and a
  restore enqueues the job for every restored Asset whose bytes lag.
- **Adopting a new key.** Every transaction that first references a key it
  wrote earlier (ingest, rewrite, a person-portrait upload, a Processing
  upload, and any later writer of the same shape) takes the per-object lock that settle takes
  (§7.4) for that key, confirms the file still exists with the size it
  wrote, and only then references it. A sweep claim settled before that
  lock fails the write cleanly (the client retries) instead of committing a
  locator to an unlinked file, and a claim settled after it sees the
  reference and keeps the object. Restore's R1 follows the same rule for
  staged keys.
- **Delete**: the existing claim model is kept as specified in
  `backend/AGENTS.md`, with three changes: the claim table is
  `object_cleanup_claims(namespace, name, library_id, recorded_at,
  last_attempt_at, hold)`; the three-valued reference check counts Asset
  locators, person portraits, saved remote images (#1351), Processing item
  locators (§11.5) and live restore runs' staged keys instead of `works.file_path`; the retry pass
  is a job instead of a startup scan.
- **Staged restore objects** count as referenced. The three-valued
  reference check and the orphan sweep treat a key listed in
  `restore_run_objects` for a run that is neither committed nor failed as
  referenced, however old the object is, so a slow or stalled restore cannot
  lose objects that R4 will point at. R1 inserts each row under the same per-object
  lock that settle takes and only then inspects the file, so a settle either
  sees the row or has already finished before R1 decides to reuse (§11.4). When the run fails (or recovery marks
  it failed), its rows stop protecting anything and unreferenced staged
  objects become ordinary orphans; once it commits, the catalogue references
  them and the rows are deleted. A running run's staged key also belongs to
  its Library: `adopt` and R1 refuse a key another Library names, released or
  is restoring, in one statement so one snapshot sees either side of an R4 or
  release commit, and R4 refuses to commit a staged key another Library came
  to name or claim.
- **Processing items** count as referenced, in every place an Asset locator
  does: the three-valued reference check, the `adopt` refusal of a key
  another Library names, the release check that keeps a key its own
  Library still names, the orphan sweep and the backup object inventory.
  Import moves a key from the item to the new Asset in one transaction, so
  the key is never unreferenced in between (§11.5).
- **Orphan sweep** (`objects.sweep`, maintenance job): lists the namespace and
  claims objects that no catalogue row references and that are older than a
  grace period (24 h default), so an ordinary write is not claimed; a write
  that stalls past the grace period is caught by its adoption check above
  rather than by age. It runs on demand and weekly, in bounded passes that
  resume after a cursor: each pass reads a namespace with one `list_keys` call
  that holds at most a page of names. The week counts from the end of the last
  cycle, the succeeded pass that reached the end of the listing and left no
  revisit; a cycle cut short by a failed pass starts again at the next idle
  tick. A key whose metadata read fails is not a missing key: the sweep never
  claims it, examines the later keys, and revisits up to 100 such keys by name
  after 10 minutes, 1 hour, 6 hours and 24 hours. A cycle that still has an
  unreadable key then ends with `complete: false` in its job progress, and the
  next weekly cycle examines the key again. A namespace that cannot be listed
  or read fails the pass. The sweep never deletes directly, it only records
  claims, and claims are settled by the usual three-valued check.
- **Cleanup scheduling**: the releasing command enqueues `objects.cleanup`
  (deduplicated); each worker's idle tick enqueues it when a claim is due
  (never attempted, or attempted at least 10 minutes ago) and no cleanup
  job is queued or running, which also covers claims left by a restart.
  Each pass settles a bounded batch and enqueues the next one only while
  claims are due.
- **Why immutable**: backup can copy exactly the bytes a snapshot references
  (§11.4); clients can cache by `content_sha256`; object storage later
  (#311 Phase F) needs no special mode; and #60 §9.4's generation protocol and
  its crash cases disappear. The cost is extra writes per annotation save
  (one new PDF object per materialization), bounded by the cleanup job.
  If write amplification proves unacceptable, materialization can be coalesced per Asset
  by a debounced job without changing the model.

### 11.3 Backup and cleanup coordination

A backup holds `pg_advisory_lock_shared` on `(library, 'objects')` for its
whole run. The cleanup job takes the same key **exclusively** per batch with
`pg_try_advisory_lock`, and skips the batch while a backup runs. So an object
referenced by the backup's snapshot cannot be deleted before the backup has
copied it, and backups never block ordinary writes.

Processing items (§11.5) need no lock of their own. Their bytes are
ordinary immutable objects covered by the objects lock, and their rows are
in the snapshot, so a backup holds either a queued item and its object or,
after an import, the Asset that references the same key.

### 11.4 Library backup format 2 and restore (PG19)

#### Archive

`.prks-backup`, `FORMAT_VERSION = 2`, one Library:

```
manifest.json        format, format_version, created_at, prks_version,
                     schema_version, schema_fingerprint, library_id,
                     source instance_id,
                     interchange: {table: [{column, type}]},
                     identities: {users|devices: {rows, sha256}},
                     tables: {name: {rows, sha256}}, objects: {key: {size, sha256}},
                     left_out: {key: {size, sha256}}
identities/users.csv    archive_user_id, display_name   (no login, no credentials)
identities/devices.csv  device_id, archive_user_id, label, first_seen
db/<table>.csv       the Library's rows of one canonical table, its stored
                     (non-generated) columns, in dependency order
objects/<key>        every object referenced by the snapshot (stored, not deflated)
```

**Processing items** are content rows like any other family, and the keys
they reference are in `objects` like Asset keys. Restore needs no special
step for them: no inbox payload, path rewrite, collision handling or held
rows.

**Files left out.** A backup can be made without the sound files and videos of Works
(`without_recordings`). The rows stay complete, and `left_out` names each
such object with its size and hash, so an archive without a file always says
which one. Files that wait in Files for Processing are never left out. Only
the kinds that `media_files.may_be_left_out` names can stand there; R0
refuses any other key, and a key that is also in `objects`. An object that a
row references and that is in neither list refuses the backup
(`object_missing`), with one exception: `left_out_objects` records the
objects that a restore did not bring, and a later backup, also a full one,
names those in `left_out` again while they are absent from the store.

**Archive member and path checks.** R0 checks:

- Every member name is a normalized relative POSIX path: no absolute or
  drive path, no `.` or `..` component, no backslash, NUL or empty
  component.
- No symlink or special entry, and no duplicate member or manifest entry.
- Format 1's resource bounds stay: the entry-count cap
  (`DEFAULT_MAX_ZIP_ENTRIES`), the declared-uncompressed-size cap
  (`DEFAULT_MAX_UNCOMPRESSED_BYTES`), compression-ratio rejection
  (`DEFAULT_MAX_COMPRESSION_RATIO`) and the free-space preflight
  (declared size plus `DISK_MARGIN_BYTES`) on the staging filesystem, all
  before R1 writes anything. R1 counts the bytes it extracts and stops at
  each member's declared size.
- Every member belongs to the archive layout above (`manifest.json`,
  `identities/*.csv`, `db/<table>.csv` for a content table, `objects/<key>`
  with a valid key), and every member is listed in the
  manifest. Both `identities` entries and every `tables` and `objects`
  entry have their member, with the recorded row count and hash.

**Object types.** Before R1 writes any object, every archive object must be
the type its key declares, as PRKS writes it: an `asset-objects` name ends in
`.pdf` and its bytes start with `%PDF-`, or it ends in the name of a sound
format and its bytes start as that format does (`media_files.py`); a `portraits` or `remote-images`
name ends in `.webp` or `.jpg` and its bytes start with that format's
signature. One mismatch refuses the restore (`object_type`). The check reads
only each object's first bytes; the bytes are never decoded here, and a
legitimate backup restores byte for byte.

R1 extracts with exclusive create below the staging directory, so names
that collide on a case-insensitive filesystem fail closed. R1 resolves
every destination through the containment helper (`resolved_child_path`
in `backend/storage/paths.py`) and never follow a link.

**Encoding: text, not binary `COPY`.** PostgreSQL documents its binary
`COPY` format as less portable across server versions and architectures and
tied to column types, so an archive written by one major version or schema
could become unreadable before migrations get a chance to run. Format 2
therefore uses `COPY (SELECT <column list> FROM prks.<table> WHERE
library_id = '<validated id>' ORDER BY <primary key>) TO STDOUT WITH (FORMAT
csv, HEADER true, ENCODING 'UTF8')`. The export session pins `TimeZone = UTC`,
`DateStyle = ISO`, `IntervalStyle = iso_8601`, `bytea_output = hex` and
`extra_float_digits = 3`, so every value has one textual form. The column
list is the table's columns with `attgenerated = ''`: generated columns such
as the `*_key` identity keys (§8.1) are never exported, because `COPY … FROM`
refuses them, and restore recomputes them under the instance's own identity
rule.

The manifest's `interchange` block is the conversion contract. It lists every
exported (non-generated) column with an **interchange type** from a small fixed vocabulary (`text`,
`int64`, `bool`, `timestamptz` as ISO 8601 UTC, `json`, `uuid`, `bytes` as
hex), independent of the column's PostgreSQL type. Restore reads a column by
its interchange type and casts it into whatever type the current schema uses,
so a later type change (say `text` to `uuid`) is a cast in a forward
migration, not an unreadable archive. Changing a column's interchange type is
an archive format change: it bumps `format_version` and ships a converter for
the older version.

#### What is exported

- **Canonical rows**: the tables on one explicit, versioned allowlist of
  **content tables** (`BACKUP_CONTENT_TABLES` in the backup module), never
  "every table with `library_id`". The same list drives export, staging, the
  R4 delete and the R4 insert, so access, identity and operational rows are
  never exported, deleted or replaced by a restore. It includes the domain
  tables, cleanup claims (they travel with the objects they describe), revisions and the sync ledger. A schema test fails when a
  library-scoped table is on neither this list nor the excluded list below,
  so a new table cannot silently join or miss backups. The ledger and revisions are operational, but they
  travel with the data they describe so exact replay stays correct (§7.3).
- **Attribution identities, without credentials**: every user referenced by
  an exported row (ledger `user_id`, `created_by`-style columns) as
  `archive_user_id` and display name, and every device referenced by the
  ledger. Login names, password hashes, sessions, login device tokens and
  bootstrap tokens are never exported.
- **Not exported, and never touched by restore** (the excluded list):
  `library_memberships` (who may access a Library belongs to the target
  instance, not to the backup), `sessions`, `jobs`, `backup_runs`,
  `restore_runs`, `restore_run_objects`, `left_out_objects` (written by R4
  from the archive's `left_out`), the `derived` schema (deleted and
  rebuilt by R4 instead), instance settings and secrets, the root marker and
  lease, deployment configuration.

#### Snapshot and verification

- One REPEATABLE READ READ ONLY transaction with an exported snapshot
  (`pg_export_snapshot()`), so the table copies, the identity lists and the
  object list agree. Objects are copied while the shared objects lock is held
  (§11.3).
- Verify before publishing: re-read the archive, check every hash,
  then load it into a scratch schema exactly as restore stages it (below),
  including identity mapping and constraint checks. Only a verified archive
  is offered for download.

#### Staging schema

The migration files schema-qualify every object as `prks` or `derived`
(§6.1), so running them cannot build a separate staging schema; they would
target the live one. Restore and backup verification therefore build
`restore_<id>` from the live tables' own definitions with `CREATE TABLE …
(LIKE prks.<t> …)`, which carries columns, defaults, `CHECK` and `NOT NULL`
constraints, primary keys and unique indexes. `LIKE` does not copy foreign
keys, so R1 checks them with anti-join queries generated from the live
tables' `pg_constraint` rows, with each parent side redirected to where the
parent will be after R4:

- a parent in `BACKUP_CONTENT_TABLES` → its staged table `restore_<id>.<parent>`
  (R4 replaces the live rows, so a live parent proves nothing);
- `devices` → `prks.devices` plus the staged new-device mapping (new devices
  exist only in staging until R4);
- `libraries` and `users` → the live tables, after identity mapping;
- global seed and reference tables that no backup carries (such as
  `argument_verdicts`) → their live tables.

A schema test fails if a foreign key of a content table points at a parent
that none of these rules routes.

R4's inserts into the live tables enforce the same keys again.

Before 1.0 the baseline files are edited in place and the schema version
does not change when they are, so the version alone cannot detect drift.
Backup therefore records `schema_fingerprint`, the SHA-256 of the
normalized catalog of the `prks` schema computed by the same code as the
schema-check test (§4.4), and R0 refuses an archive whose fingerprint
differs from the live database's, or whose `interchange` column list
differs from a live table's non-generated columns, with a message naming
both versions and the first differing table. After 1.0, an archive from an
older schema version is first loaded into a scratch database that the runner
builds at that version and migrates forward, then copied into the staging
schema. How that scratch database is provisioned (it needs `CREATEDB` or an
operator-supplied URL) is decided with the 1.0 compatibility work, which the
golden-archive CI (below) tests.

#### Identity mapping on restore

The staged rows refer to the archive's Library, users and devices; the
target instance has its own. Before anything is committed, restore builds
three mapping tables in the staging schema and rewrites every reference
through them:

- **Library.** The archive's `library_id` maps to the target Library `L`
  that the restore replaces: itself when restoring in place, the
  instance's own Library (minted at bootstrap) when restoring into a new
  instance. Every `library_id` column of every staged table, ledger and
  revisions included, is rewritten to `L`. Entity IDs keep their values, so
  restoring one Library's archive over a *different* Library of the same
  instance, while the original still holds those IDs, is refused before
  commit (the global primary keys would collide); that case is "restore as a
  new Library", which is left to after 1.0 (below).
- **Users.** An `archive_user_id` that exists in the target instance (restore
  into the same instance) maps to itself. Any other maps to the restoring
  owner (in 0.8 there is exactly one user). A later multi-user restore UI may
  offer a per-user choice; the mapping table is already the place for it.
- **Devices.** A device is keyed by its user, so an archive device maps to
  the same `device_id` of the mapped user; archive users mapped to one user
  share that user's device of each ID. One the mapped user already has is
  reused. Any other is recorded in the staging mapping and inserted by the R4
  transaction together with the content swap; R1 never writes to
  `prks.devices`, so a restore that fails before R4 leaves no device behind.
  Another user's device with the same ID is a different device and is never
  touched.
- **Ledger retention.** Ledger rows are kept with their mapped user and
  device, so an operation a browser already sent replays its stored result
  (same `op_id` and hash) instead of re-applying. In a *different* instance,
  browsers do not send queued operations at all, because their stores are
  scoped by instance (§10.3, §10.6); the ledger then only preserves history.
- After mapping, every foreign key into `libraries`, `users` and `devices`
  must resolve; the staging check runs the same constraint set as the live
  schema.

#### Restore exclusion protocol

A maintenance flag set and cleared inside one transaction would never be
visible to anyone else, because PostgreSQL does not expose uncommitted values.
Restore therefore uses a **committed** admission state plus a lock that
drains in-flight writers:

- **The Library maintenance lock.** Every library-scoped command (REST,
  durable operation or job handler) starts its transaction with
  `pg_try_advisory_xact_lock_shared(lib_key(L))` and then reads
  `libraries.maintenance`. If the lock is unavailable or the flag is set, the
  command refuses with 503 `MAINTENANCE` before writing anything; the browser
  treats that as "hold", never as a terminal refusal (§10.4). Workers also
  skip claiming jobs of a Library in maintenance.
- **Objects lock.** Backup holds `(L, 'objects')` shared; cleanup and the
  orphan sweep take it exclusive with a try-lock per batch (§11.3).
  A backup refuses to start while the Library is in maintenance.

Restore runs these phases, recorded in a `restore_runs` row with a lease
(`locked_until`, renewed while it runs):

| Phase | What happens | Visible to others |
| --- | --- | --- |
| R0 Validate | Hashes, manifest, schema and format version (newer refused; after 1.0 older accepted); before 1.0, `schema_fingerprint` and the `interchange` column lists must match the live database (see "Staging schema"); archive members pass the containment checks of "Archive member and path checks" | Nothing |
| R1 Stage | Create `restore_<id>` without the migration runner: for each table in `BACKUP_CONTENT_TABLES`, `CREATE TABLE restore_<id>.<t> (LIKE prks.<t> INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES INCLUDING GENERATED)`, plus the mapping tables; `COPY … FROM` with interchange casts, map identities, then check every foreign key of the live tables with generated anti-joins whose parent side is redirected (staged content tables, live plus newly mapped devices, live Libraries and users; see "Staging schema"); for each archive object, under the per-object lock `pg_advisory_xact_lock(hashtextextended('obj:'||key, 0))` that cleanup's settle also takes (§7.4), insert `restore_run_objects(run, key)` and commit; only then look at the file: missing → write it from the archive with exclusive create; present with the archive's hash → reuse; present with another hash → abort (a live object is never overwritten). A `left_out` key is claimed and looked at the same way: present with its hash → reuse; missing → absent, with nothing to write | Nothing; reads and writes continue normally |
| R2 Enter | One committed transaction: `UPDATE libraries SET maintenance = 'restore', maintenance_run = <run> WHERE id = L AND maintenance IS NULL` (refused if another maintenance is active, or if a backup run is active) | From here every new command refuses with `MAINTENANCE` |
| R3 Drain | On the restore connection, in one explicit short transaction (`BEGIN; SET LOCAL lock_timeout = <drain timeout>`, then the two locks in this order, then `COMMIT` before R4's SERIALIZABLE transaction begins; §4.3), take `pg_advisory_lock(lib_key(L))` **exclusive** (waits for every in-flight command, which holds the shared lock, to commit or roll back) and `pg_advisory_lock((L,'objects'))` exclusive (waits for a running backup copy, bounded by a timeout that aborts the restore). Then re-check ownership: `libraries.maintenance_run` must still be this run; otherwise the run lost its lease, so release and abort. With cleanup now excluded by the objects lock, re-verify that every key in `restore_run_objects` exists with the archive's size; rewrite a missing one from the archive, abort on a mismatch. The recheck covers the one race PRKS can cause, cleanup unlinking a reused key, so it checks existence and size and does not rehash: same-size bytes changed outside PRKS or by bit rot could equally change a minute after R4, and detecting that is a data-root integrity check, not part of restore (maintainer decision). | Commands that slipped in before R2 finish first |
| R4 Commit | One SERIALIZABLE transaction that first locks the `libraries` row `FOR UPDATE` and aborts unless `maintenance = 'restore' AND maintenance_run = <run>` and the `restore_runs` row is still this run's live lease; then: delete the Library's rows of the content tables (the allowlist, never memberships, sessions or operational rows) and its `derived` rows, and set `search_folding = NULL` (§8.6); insert the devices the identity mapping marked as new, then the staged, mapped rows; replace the Library's `left_out_objects` rows by the `left_out` keys that are absent from the store; record a `hold` cleanup claim for every object the old catalogue referenced and the new one does not, keeping every existing `hold` claim (the archive's claims are merged by key, `hold` wins), so a second restore of an older archive never frees what an earlier restore set aside; cancel the Library's queued and running jobs (`state = 'cancelled'`, the lease cleared, `finished_at` set, `last_error = 'restore_superseded'`); set `epoch = epoch + 1` and `maintenance = NULL`; **enqueue** `derived.rebuild`, a cleanup retry, and the orphan sweep at the new epoch; mark the run committed | Atomically: the old Library before COMMIT, the restored one (with its follow-up jobs already queued) after |
| R5 Release | On an abort after R2, finalize the failure (see "Abort finalization"): clear the flag in one owner-fenced transaction. Then, on success and on every abort, release both locks (`pg_advisory_unlock_all()`) and only then drop the staging schema, because R4's commit already woke the job worker and a job is refused while the restore holds the Library lock. The dedicated restore connection is closed, never returned to a pool | Normal operation, immediately after an abort as after a commit |

**Abort finalization.** A restore that fails after R2 but whose process is
still alive (an R3 lock timeout, an R3 re-verification failure, an R4
rollback such as `40001`, a constraint error or `53100`) finishes the
failure itself rather than leaving the Library in maintenance until its
lease expires. While it still holds whatever locks it took in R3 (the
exclusive Library and objects locks, if it got that far), on the restore
connection:

1. One transaction
   locks the `libraries` row `FOR UPDATE` and, only if `maintenance =
   'restore' AND maintenance_run = <run>`, sets both to `NULL` and marks the
   `restore_runs` row failed with the error. `epoch` is unchanged, because
   nothing was restored. If the run no longer owns the flag (recovery took
   it over), the transaction changes nothing.
2. Then R5 releases the locks and drops the staging schema.

If the connection is lost before step 1 commits, the
flag stays set and crash recovery below handles the run when its lease
expires. A failed restore therefore accepts ordinary commands as soon as
its process has finalized it.

**Crash recovery.** PostgreSQL releases advisory locks when the restore
connection dies. A crash before R2 leaves nothing to undo except the staging
schema and staged objects (dropped, and swept as orphans). A crash between R2
and R4 leaves the flag set with the live data untouched: when the run's lease
expires, startup or the maintenance reaper clears `maintenance` for that
`maintenance_run` and marks the run failed.

**Database capacity: an accepted risk.** R0 checks free space on the
staging filesystem only. The application cannot see free space on the
PostgreSQL volume, and R1 and R4 each need room there for about one more
copy of the Library's rows. 0.8 adds no privileged disk-space probe and no
operator-set restore headroom; the maintainer accepted the residual risk. The design commits to these expectations instead:

1. **No partial commit.** R1 writes only into `restore_<id>`, and R4 is
   one transaction. A failed R1 or R4 statement, a disk-full error
   (`53100`) included, rolls back, and the live Library keeps its
   pre-restore content. No restored row is visible until R4 commits.
2. **Clear failure.** A restore reports success only after R4's COMMIT
   returns. Any database error marks the run failed with the PostgreSQL
   error code and message, and the restore response and the restore UI
   show that failure, never a success. If marking the run
   failed cannot be written either, the run stays live until its lease
   expires, and recovery then marks it failed.
3. **No promise of automatic recovery.** If PostgreSQL cannot write WAL,
   it stops (PANIC), and starting it again can need an administrator to
   free space on the volume first. PRKS does not promise uninterrupted
   service or automatic recovery in that case.
4. **Safe cleanup after capacity returns.** Dropping a failed run's
   `restore_<id>` schema and deleting its
   staging directory are idempotent. Startup and the maintenance reaper
   retry them on every pass, so they complete once there is room, and they
   never touch live tables.
5. **Monitoring and headroom** are documented for deployment (§12.3).

**Fencing a restore that lost its lease.** A restore process can stall
rather than die, outlive its lease and then resume. Recovery therefore never
clears the flag from under a live restore, and a stale restore can never
commit:

- Recovery clears the flag only while holding
  `pg_try_advisory_xact_lock(lib_key(L))` exclusive, in one transaction that
  checks `maintenance_run = <run>` and the expired lease. The transaction-level
  lock is released by that transaction's commit or rollback, so a pooled or
  long-lived worker connection never keeps the Library's exclusive lock after
  recovery. A restore that has
  reached R3 holds that lock, so recovery cannot get it and leaves the run
  alone until the restore connection ends; a hung restore therefore keeps
  the Library in maintenance (safe) rather than losing writes.
- A restore that stalled between R2 and R3 and was recovered finds, after
  taking the lock in R3, that `maintenance_run` is no longer its run, and
  aborts.
- R4 re-checks the same ownership inside its own transaction, under a row
  lock on `libraries`, so even a stall between R3 and R4 cannot commit a
  replacement over writes accepted after recovery. A crash after R4 leaves the
restored Library with its holds recorded and its rebuild, cleanup retry and
orphan sweep already queued, because they were enqueued in the R4
transaction (the same transactional-outbox rule as §5.2). The only R5 work a
crash can skip is dropping the staging schema; startup drops any
`restore_<id>` schema whose run is committed or failed. No file-rename
journal is needed for the database half.

**Search while rebuilding.** R4 deletes the Library's `derived` rows rather
than leaving stale ones, so search can never return rows of the replaced
Library. Until the `derived.rebuild` job for the Library succeeds, search
responses carry `index_state: "rebuilding"` and the UI says results are
incomplete.

#### Restore epoch: fencing work that started before the restore

R2 and R3 stop new commands and drain in-flight command transactions, but
work can *outlive* a transaction: a job handler computing between two
transactions, a job queued before the restore, a browser tab that loaded the
old Library, and a browser outbox with pending intents. Matching revision
numbers cannot tell these apart from current work, because restoring an older
snapshot lowers revisions that later edits raise to the same numbers again.
So every Library has a monotonic `epoch` (§6.2), and R4 advances it.

- **Commands.** Every command states the epoch it acts on, and after taking
  the maintenance lock shared it compares that with `libraries.epoch`. A
  mismatch refuses with 409 `LIBRARY_EPOCH_CHANGED` before any write.
  Authorization comes first, so only an authorized actor learns that the
  Library is under maintenance or was restored. The precedence in a command
  is: a missing or malformed epoch 400 `LIBRARY_EPOCH_REQUIRED` (it needs no
  database and reveals nothing; over HTTP the session is resolved first, so
  a request without one gets 401); no live session, account, membership or
  job lease 401;
  a missing capability, or a device that is not the actor's, 403; then
  maintenance 503 `MAINTENANCE`; then a stale or newer epoch 409
  `LIBRARY_EPOCH_CHANGED`. Locks are taken in one order before any decision:
  the maintenance key (shared, try-lock), the `libraries` row (`FOR SHARE`;
  `FOR NO KEY UPDATE` for a command that changes the row itself, such as
  Library settings, so two such commands queue instead of deadlocking on a
  lock upgrade), then the session, membership, user and claimed device rows
  (`FOR SHARE`). Credential expiry is checked against `clock_timestamp()`
  after those waits, not `now()`.
- **API requests.** The browser sends the epoch it loaded in a
  `PRKS-Library-Epoch` header on every authenticated, Library-scoped
  mutation and in every durable operation envelope. Such a mutation without
  it is refused with 400, so no client can bypass the fence. Identity and instance routes act on no
  Library and are exempt: bootstrap, login, sign-out and session renewal,
  which a browser must be able to call before it has loaded an epoch. Responses carry the current
  epoch.
- **Jobs.** A job records `library_epoch` when it is enqueued. R4 cancels
  every queued and running job of the Library and clears its `lease_id`, and
  the claim statement only selects jobs whose `library_epoch` equals the
  Library's current epoch (§12.1). A handler that is still running after R4
  is fenced twice: its commands carry the job's epoch and are refused, and its
  heartbeat and completion match on `lease_id` and update nothing. Derived
  writes from a handler run in the same kind of fenced transaction.
- **Browser outboxes.** Older-epoch intents and drafts go to review-only
  recovery, as §10.4 describes, so unsent text is kept and never silently
  applied to the replacement state.
- **Replay.** An `op_id` already in the restored ledger still replays its
  stored result (§7.3), because the restored state contains its effect.

`epoch` is per Library and never decreases, including across restores of
older archives, so it also distinguishes two restores of the same archive.
A restore into a new instance needs no special case: the instance ID already
differs, so browsers never send those queues (§10.6).

**Old objects** stay under `hold` claims, never deleted automatically, until
the user confirms "discard the replaced library's files" or a documented
retention elapses: rollback material is never destroyed implicitly.

Entity IDs are global (§6.2), so 0.8 restores an archive **in place of** a
Library's contents, never as an additional copy beside the original in the
same instance. "Restore as a new Library" needs ID remapping and is left to
the multi-Library work after 1.0.

**Format 1 archives** (SQLite) are refused with a clear message (PG2); no
converter exists.

**From 1.0**, a golden archive of every released format and schema version is
checked into `tests/fixtures/backups/`, and CI restores each one on every
supported PostgreSQL major (18, and 19 once released) after any schema or
type change.

**Operator disaster recovery**: `pg_dump`/`pg_basebackup` of the cluster plus
a copy of the data root is documented for administrators, but it is not the
user-facing backup and restoring it does not go through PRKS.

#### Bringing back missing entries

`POST /api/backups/contents` lists the entries of a staged archive (Works,
Folders, Playlists, Persons, People groups, Concepts, Positions, Arguments and
Projects) with their state in the Library, and changes nothing.
`POST /api/backups/bring-back` adds chosen entries that the Library lacks
(`backend/domain/maintenance/missing.py` and `bring_back.py`). Both need
`ADMIN_LIBRARY`, the second also a step-up, and both refuse an archive of
another Library.

- A run is a `restore_runs` row: R0 and R1 are those of a restore, but R1
  stages only the objects of the added entries.
- The rows are added in one SERIALIZABLE command, which compares the archive
  with the Library again. An entry that is not missing any more refuses the
  whole run (`library_changed`). There is no maintenance state, and the epoch
  stays, so devices keep their queued changes.
- Entries keep their ids, so links in notes work again. An entry brings the
  missing entries it names, also those that its Research Note links to. A row the Library has is never updated, except the
  revisions of the lists that gain a member.
- A link comes back when both its ends are in the Library afterwards and one of
  them was added. A credit or an Argument source on one version of a Work needs that version. A Tag, a Concept parent and an Argument target come back only
  with the entry that carries them.
- An id that was merged away, or whose unique name another entry holds now,
  stands for that entry and is not offered.
- Every revision scope that names an added id continues above both the
  Library's tombstone and the archive's count, so a change that a device made
  before the deletion is refused and not applied to the returned entry. The
  revision of a Project, question, Project link or Passage is in its own row,
  so the deletion leaves none: it starts again at the milliseconds of the
  clock, which no count of edits reaches.
- Jobs rebuild the search text, research references and page labels.

### 11.5 Processing queue

Files for Processing is a **managed upload queue** (decision 12, §16).
There is no inbox directory, scanner, watcher, stored path, claim or recovery
state, inbox lock or inbox backup payload. The browser uploads PDFs into
managed objects, the user edits a draft of each Work, and import turns an
item into a Work in one transaction.

**Tables** (`160_processing.sql`):

- `processing_items`: `id` (`PI-` prefix), `library_id`,
  `original_filename` (display only: never a path, never unique),
  `object_locator` (the `asset-objects` key of the uploaded bytes),
  `sha256` and `byte_size` of those bytes, `status` (`ready`,
  `imported` or `deleted`), `revision`, `upload_key`, `uploaded_by`,
  `created_at`, `updated_at`, `imported_at`, `imported_work_id`,
  `deleted_at` and `pdf_facts` (what the PDF says about itself, below).
  `UNIQUE (library_id, upload_key)` makes uploads idempotent, and an index
  on `(library_id, sha256)` serves duplicate warnings. A `ready` item has
  `object_locator` and neither `imported_at` nor `deleted_at`; an
  `imported` item has `imported_at` and no `object_locator`; a `deleted`
  item has `deleted_at` and no `object_locator` (a `CHECK`).
  `imported_work_id` references the Work `ON DELETE SET NULL`, and Work
  merge re-points it (§7.1).
- `processing_item_drafts`: one row per `ready` item, with every Work field
  import carries into the Work: `title`,
  `status_draft`, `published_date`, `abstract`, `source_url`, `author_text`,
  `year`, `publisher`, `location`, `edition`, `journal`, `volume`, `issue`,
  `pages`, `isbn`, `doi`, `doc_type`, `private_notes` and `thumb_page`, plus
  `target_folder_id` (`ON DELETE SET NULL`, so a deleted folder leaves the
  item for "Uncategorized").
- `processing_item_roles` (Person, role type, order; `ON DELETE CASCADE`
  from the Person) and `processing_item_tags` (no cascade from the Tag: a
  Tag delete removes these links and a Tag merge moves them, as it does
  `work_tags`). Both hang off the draft and are deleted with it. A Person
  or Tag merge advances the `revision` of each draft it rewrites, because
  an edit replaces the whole role or tag list. A delete does not: an edit
  that names the deleted record is refused.

There is no `uploading`, `pending` or `error` state. A row exists only once
its bytes are durable and adopted, and a failed import changes nothing, so
`ready` is the only live state. `imported` and `deleted` are terminal
**markers** (below): the row keeps its `upload_key` reserved forever.

**Upload** (`POST /api/processing-items`): the body is the raw PDF
(`Content-Type: application/pdf`), with `Content-Length` required, the
original filename percent-encoded (UTF-8) in `PRKS-Filename`, and a
client-minted `Idempotency-Key` per file. `PRKS-Folder-Id` may name the
Folder the draft starts with; one that is gone is left out. One request carries one file, so a
picker selection and a drop share the same call, and each file has its own
progress, failure and retry. The controller is `backend/api/processing.py`;
the wire contract is `backend/api_contract/processing_items.py` and
the `processing-items` operations of `docs/api/openapi.json`.

1. Authenticate, resolve the Library and check maintenance and the epoch,
   before reading the body.
2. Look up `(library_id, upload_key)`. A hit returns that item without
   reading the body: a `ready` item or an imported marker as it is, and a
   deleted marker as `PROCESSING_ITEM_DELETED`. A replay never recreates
   an item the user removed or imported.
3. Otherwise stream the body into a fresh key through `put_new` with a
   bounded buffer: the first bytes must be `%PDF-`, or those of the sound or
   picture format that `Content-Type` names (`media_files.py`), the body must match
   `Content-Length` and stay under the upload cap, and the backend hashes
   and syncs it before publishing (§11.2). Nothing is linearized.
4. One Library command adopts the key (§11.2) and inserts the item and its
   empty draft with `ON CONFLICT (library_id, upload_key) DO NOTHING`. A
   concurrent upload with the same key that committed first wins: this
   command releases its own key in the same transaction, reads the
   winner's row and answers exactly as step 2 does for its current state
   (so a winner deleted in the meantime answers `PROCESSING_ITEM_DELETED`).
   The two never both appear.
   The same command queues a `processing.pdf_facts` job. The job reads
   title, authors, publication year, DOI, page count and first line of text
   in a restricted child (`backend/pdf/pdf_facts.py`), stores them on the
   item, and gives them to the empty fields of a draft at revision 0. It
   never changes a draft that somebody edited, and a file it cannot read
   only gets the state `protected` or `unreadable`. For an EPUB the job reads
   the title, authors, year, DOI, ISBN and publisher from its package
   (`backend/media/epub.py`), and `protected` means the shop's DRM.
5. Respond `201` (or `200` for an existing item) with the item and any
   **duplicate warning**: other `ready` items or Assets of this Library with
   the same `sha256`, at most ten of each with a flag when there are more,
   so the warning stays bounded however often the bytes repeat. A duplicate
   is never merged, refused or discarded, and filenames may repeat freely.

**Upload in parts** (`/api/file-uploads/{upload_id}`, `backend/api/file_uploads.py`):
a client sends a file over 16 MiB in parts of at most 4 MiB, so a lost
connection costs one part.

- `GET /api/storage-space` names the free space without the server's reserve
  (1 GiB, or 1% of a smaller disk), the part size and the limit for each kind.
- The client names the upload. The server keeps the parts in one partial write
  in the `asset-objects` namespace, whose name is a digest of the Library, the
  account and that name. So an account reaches only its own uploads. There is
  no row: `GET` answers how many of its bytes are durable.
- The name comes from the size, the name, the date and the ends of the file, so
  two files can have one. Each client chooses a random `generation`, and the
  stored bytes keep that of the client that sent them. `PUT` and `finish` name
  it. Bytes of another generation are used only when the client has compared
  their CRC-32 (`GET` with `check`) with its file; `takes` then makes them its own.
- `PUT` with `offset` adds one part. It checks the size and the room before it
  reads the body, and the first bytes with the first part. Another offset than
  the stored size, another generation, or a partial write that another request
  holds, is `409 UPLOAD_NOT_THERE`, and the client asks for the state again.
- `POST …/finish` runs steps 2 to 5 above with the partial write in place of the
  body. A used `Idempotency-Key` answers first, so a lost answer does not send
  the file again.
- A finish that the disk has no room for leaves the parts. So does one that
  ends before the object has its name.
- `DELETE` removes the parts of its generation. The sweep of write temporaries removes those
  that nobody touched for 24 hours.

A full disk is `507 STORAGE_FULL`, from the check, from a write (`ENOSPC`,
`EDQUOT`) or from PostgreSQL (`53100`). No item exists then.

A response sent before the whole body was read (an idempotent hit, an
authentication, maintenance, size or type refusal) carries
`Connection: close` and the server closes the connection, so unread bytes
can never be parsed as the next request on a persistent connection. The
upload holds the Library's read gate while the body streams, and a restore
waits for every read to finish, so the body must arrive within a bound:
each read waits at most 30 seconds for data, and the whole body must arrive
within 60 seconds plus its declared length at 256 KiB/s. A stalled or
trickling upload is answered `408 PROCESSING_UPLOAD_TIMEOUT` with
`Connection: close`, and nothing is published. A client that disconnects
mid-upload, a short body or a crash before step 4 leaves only an
unreferenced object, which the orphan sweep collects; no item appears.

**Edit** (`PATCH /api/processing-items/{id}`): the request carries the
`revision` it edited. The command locks the item `FOR NO KEY UPDATE`,
answers `409` with the current item when the revision differs, refuses a
marker (`PROCESSING_ITEM_IMPORTED` or `PROCESSING_ITEM_DELETED`) whatever
its revision, then writes the draft, roles and tags and increments
`revision`, all in one transaction. Folder and Tag references are taken
`FOR KEY SHARE`. It runs SERIALIZABLE when it adds a tag link, because
`processing_item_tags` is a peer table of Tag merge (§7.1).

**Import** (`POST /api/processing-items/{id}/import`, and
`POST /api/processing-items/import` for a list): one command per item, each
in its own SERIALIZABLE transaction with the usual retry, so one item's
failure never affects another's and a batch answers with a result per item.
In a batch, a filesystem error while the item's object is checked is that
item's `PROCESSING_OBJECT_UNREADABLE`; the item stays `ready` for a retry.

1. Lock the item. If it is `imported`, create nothing: answer with its
   `imported_work_id`, or with `IMPORTED_WORK_DELETED` when that Work was
   deleted. A retry, however late, never creates a second Work. If it is
   `deleted`, refuse with `PROCESSING_ITEM_DELETED`.
2. Resolve the target folder (key share) or "Uncategorized".
3. Create the Work, Manifestation and Asset through `create_work` (§6.4) with
   the item's key as the Asset's `storage_locator` and its `sha256` as
   `ingest_sha256` and `content_sha256`. The key is already adopted by this
   Library, so `create_work` takes the per-object lock and re-checks it
   like any adoption. Then the roles, tags and folder filing, through their
   own commands. The request can name new People with their credits
   (`new_people`): they are created here too, each credit at its `position`
   among the item's roles, so a refused import leaves no Person.
4. Delete the draft (with its roles and tags), set `status = 'imported'`,
   `imported_at` and `imported_work_id`, and clear `object_locator`. The
   key moves from the item to the Asset inside this transaction, under its
   per-object lock, so cleanup sees one of the two references at every
   moment.
5. Enqueue the follow-up jobs (`text.extract`, search and research
   indexing) in the same transaction, as Work create does.

No bytes are written or moved, so a serialization retry repeats nothing
outside the database. A failure rolls back: the item, its object and its
draft stay as they were, and the error is returned, not stored.

**Delete** (`DELETE /api/processing-items/{id}`): locks a `ready` item,
deletes its draft (with its roles and tags), sets `status = 'deleted'` and
`deleted_at`, clears `object_locator` and releases the key
(`lifecycle.release`), all in one transaction; `objects.cleanup` deletes the
bytes. Deleting a `deleted` item succeeds again with no change, and an
`imported` item cannot be deleted. Delete, import and an upload replay
of the same key serialize on the item row, so a replay racing a delete
returns either the `ready` item (which the delete then removes) or the
deleted marker, never a new item.

**Markers** (`imported` and `deleted` items) are kept indefinitely: the
item ID, state, `upload_key`, `sha256`, `byte_size`, original filename,
timestamps and, for an import, the Work reference. They make upload,
import and delete retries idempotent without a time window and keep
provenance. They are not listed in the queue, and nothing prunes them;
retention can be revisited if database growth ever requires it.

**Queue** (`GET /api/processing-items?limit=&cursor=`): `ready` items with
their drafts, oldest upload first, one page (at most 500, default 100) per
request with an opaque `next_cursor`. `GET /api/processing-items/{id}`
answers any item, markers included, so a client can learn what became of an
item it lost track of.

**Preview** (`GET /api/processing-items/{id}/pdf`): streams a `ready`
item's object with `HEAD` and `Range` support through the same object read
path as Asset PDFs, for the PRKS viewer in read-only mode. The original
bytes are served as uploaded. The bundled viewer (EmbedPDF 3.x) fetches
the whole file and opens it from memory, so linearization gives it no
progressive loading and the queue does not linearize. If a later viewer
loads progressively, optimizing an imported PDF is an Asset rewrite
(§11.2), not a queue state.

**Frontend.** The queue page (#40) uses only this API.

### 11.6 Pre-0.8 data roots

A root containing `prks_data.db` is a pre-0.8 library. Startup of 0.8 refuses
to bind it as a new PostgreSQL library and says so: "this folder holds a
library from an earlier PRKS version, which 0.8 cannot open". It never
deletes, renames or modifies the file. A fresh root (or an explicit new
directory) is used instead. This is the "never silently destroy unknown
personal files" rule applied to the clean start.

---

## 12. Jobs, workers and deployment

### 12.1 Jobs table (PG15)

```sql
CREATE TABLE prks.jobs (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  library_id    text REFERENCES prks.libraries ON DELETE CASCADE,
  library_epoch bigint,               -- libraries.epoch at enqueue; NULL iff library_id IS NULL
  kind          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}',
  dedupe_key    text,                 -- coalesces repeated enqueues of the same work
  singleton_key text,                 -- at most one running per key
  state         text NOT NULL DEFAULT 'queued'
                CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  priority      smallint NOT NULL DEFAULT 0,
  run_after     timestamptz NOT NULL DEFAULT now(),
  attempts      integer NOT NULL DEFAULT 0,
  max_attempts  integer NOT NULL DEFAULT 10,
  lease_id      uuid,                 -- minted on every claim; fences stale workers
  locked_by     text,
  locked_until  timestamptz,
  last_error    text,                 -- metadata-only, per logging privacy rules
  progress      jsonb,
  created_by    text REFERENCES prks.users,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  CHECK ((library_id IS NULL) = (library_epoch IS NULL)),
  CONSTRAINT jobs_attempts CHECK (max_attempts >= 1 AND attempts BETWEEN 0 AND max_attempts),
  CONSTRAINT jobs_lease CHECK ((state = 'running') = (lease_id IS NOT NULL)
    AND (lease_id IS NULL) = (locked_by IS NULL)
    AND (lease_id IS NULL) = (locked_until IS NULL)),
  CONSTRAINT jobs_claimed CHECK (state NOT IN ('running', 'succeeded', 'failed') OR attempts >= 1),
  CONSTRAINT jobs_finished CHECK ((state IN ('succeeded', 'failed', 'cancelled')) = (finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX jobs_dedupe ON prks.jobs (kind, dedupe_key) WHERE state = 'queued';
CREATE UNIQUE INDEX jobs_singleton ON prks.jobs (singleton_key) WHERE state = 'running';
CREATE INDEX jobs_ready ON prks.jobs (priority DESC, run_after) WHERE state = 'queued';
CREATE INDEX jobs_expired ON prks.jobs (locked_until) WHERE state = 'running';
```

- **Row states.** The database refuses a row whose columns disagree with its
  state:
  - A running job MUST hold a lease (`lease_id`, `locked_by`,
    `locked_until`, all set). No other state holds one. A running row
    without a lease would never be reclaimed.
  - A job in a terminal state (`succeeded`, `failed`, `cancelled`) MUST
    have `finished_at`. A queued or running job MUST NOT.
  - A running, succeeded or failed job was claimed at least once. A
    cancelled job may never have been claimed.
  - `attempts` stays between 0 and `max_attempts`, and `max_attempts` is
    at least 1.

- **Enqueue** inside the command transaction (`INSERT … ON CONFLICT DO
  NOTHING` on the dedupe index, with `library_epoch` set to the epoch the
  command checked) and `NOTIFY prks_jobs` at COMMIT. The job
  exists if and only if the mutation committed: this is the transactional
  outbox.
- **Claim and reclaim** are one statement, so a job whose worker died is
  picked up by the same path as a fresh one:

  ```sql
  UPDATE prks.jobs
     SET state = 'running', lease_id = gen_random_uuid(), locked_by = %(worker)s,
         locked_until = now() + %(lease)s, attempts = attempts + 1
   WHERE id = (SELECT j.id FROM prks.jobs j
                WHERE ((j.state = 'queued'  AND j.run_after <= now())
                    OR (j.state = 'running' AND j.locked_until < now()))
                  AND j.attempts < j.max_attempts
                  AND (j.library_id IS NULL OR EXISTS
                       (SELECT 1 FROM prks.libraries l
                         WHERE l.id = j.library_id AND l.maintenance IS NULL
                           AND l.epoch = j.library_epoch))
                  AND (j.singleton_key IS NULL OR j.state = 'running' OR NOT EXISTS
                       (SELECT 1 FROM prks.jobs r
                         WHERE r.singleton_key = j.singleton_key AND r.state = 'running'))
                ORDER BY j.priority DESC, j.run_after
                FOR UPDATE SKIP LOCKED
                LIMIT 1)
  RETURNING id, kind, payload, library_id, library_epoch, lease_id, attempts;
  ```

  `attempts` counts **claims**, so a job that crashes its worker every time
  still runs out of attempts. A reclaimed job keeps `state = 'running'`, so
  the singleton index is never violated by a reclaim; only the lease changes.
- **Singleton arbitration.** A queued job whose `singleton_key` already has a
  `running` row (live or expired) is skipped, so it waits for that run to
  finish, be reclaimed or be reaped. Two workers can still race: each sees no
  running row in its snapshot and claims a *different* queued row with the
  same key, and the second `UPDATE` then fails on `jobs_singleton` with
  `23505` once the first commits. The claim runs as its own single-statement
  transaction, so the worker treats `23505` on `jobs_singleton` as "lost the
  race": nothing changed, the losing row is still `queued`, and the worker
  immediately claims again, when the `NOT EXISTS` now sees the committed
  running row and skips that key. Any other error stays an error.
- **Epoch.** Only jobs of the Library's current epoch are claimable, and every
  transaction a handler opens (commands, derived writes, completion) checks
  the job's epoch and `lease_id` (§11.4).
- **Lease token.** Every claim mints a new `lease_id`. Heartbeats
  (`UPDATE … SET locked_until = now() + lease WHERE id = %s AND lease_id = %s`),
  completion and failure all match on `id`, `lease_id` **and** `state =
  'running'`. A stale worker
  that resumes after its job was reclaimed updates zero rows; it learns that it
  lost the lease and discards its result. Its side effects, if any were
  already made, are covered by the next rule.
- **Idempotent handlers.** At-least-once is the only honest guarantee, so every
  handler is idempotent: canonical writes go through commands with their own
  revision or compare-and-set checks, derived writes are keyed by content
  (`asset_text` by `content_sha256`), and object deletions go through the
  three-valued claim check.
- **Run** outside the claim transaction; long jobs heartbeat. On success the
  job is marked `succeeded`; on a handled failure it returns to `queued` with
  exponential backoff in `run_after`, or becomes `failed` once `attempts` has
  reached `max_attempts`, so no job is left queued but unclaimable. A
  `MAINTENANCE` refusal is not a failure of the job: it returns to `queued`
  without spending the attempt and is claimable again after one second.
- **Retry versus a queued duplicate.** `jobs_dedupe` covers only `queued`
  rows, deliberately: an enqueue while the same work is running must still
  queue a fresh run, because the running one may have read state that changed
  since. So a failed job cannot always return to `queued`: a twin with the
  same `(kind, dedupe_key)` may already be queued. The failure update
  therefore cancels instead of requeueing when a twin exists, in the same
  statement that checks the lease
  (`SET state = CASE WHEN attempts >= max_attempts THEN 'failed' WHEN
  EXISTS (queued twin) THEN 'cancelled' ELSE 'queued' END, last_error = …`,
  and `lease_id = NULL`); the exhausted branch comes
  first, so a job's last attempt never returns to `queued`, where the claim
  would skip it forever while it held its dedupe key. The queued twin does
  the same work. If a twin
  commits between that check and the update, the update fails with `23505` on
  `jobs_dedupe` and changes nothing, and the worker repeats it, now seeing the
  twin and cancelling. Reclaim never hits this, because a reclaimed job stays
  `running`.
- A **reaper** transaction (run by every
  worker on its idle tick) marks `failed` any job that is `running` with an
  expired lease and `attempts >= max_attempts`, with `last_error =
  'lease_expired'` and `lease_id = NULL` in the same update. An exhausted
  job never stays `running` forever, its singleton key is released, and a
  worker that resumes after the reap matches no row, so it can neither commit
  handler work nor overwrite the failure. Failed jobs are visible in
  diagnostics.
- **Retention**: succeeded rows older than 7 days are deleted by a
  maintenance job; failed rows are kept until dismissed.
- **0.8 job kinds**: `text.extract`, `annotations.read_text`,
  `research.reindex_work`, `objects.cleanup`, `objects.sweep`,
  `search.repair`, `derived.rebuild`, `backup.create`, `pdf.page_labels` (#446),
  `processing.pdf_facts` (§11.5),
  `pdf.materialize` (if materialization moves off the request path), `sessions.prune`, `jobs.prune`,
  `remote_images.prune` (weekly per Library while it has saved remote images),
  `dictionaries.load` (when an owner downloads a dictionary; the lowest priority, because it takes minutes). Thumbnails stay on-demand and cached
  as derived files.
- A separate `domain_events` table for external subscribers (#314 connectors,
  automation #62) is **not** created until one exists.

### 12.2 Processes

One entry point, several roles:

| Command | Role |
| --- | --- |
| `prks serve` | HTTP; with `PRKS_EMBEDDED_WORKER=1` (default for a personal install) also runs one worker thread |
| `prks worker` | Job worker only (Compose) |
| `prks migrate` | Apply schema files, then exit |
| `prks admin bootstrap \| unlock-login \| rebuild-derived \| check-consistency \| check \| backup \| restore` | Maintenance, using the same commands as the API |

`python prks_app.py --testing` keeps working for agents and developers: it
uses `PRKS_DATABASE_URL` (or the default local test URL), refuses a
non-testing instance, runs migrations, signs in as owner on loopback and
embeds the worker.

### 12.3 Docker Compose

```yaml
services:
  db:
    image: postgres:18
    entrypoint: ["prks-db-entrypoint.sh"]   # reads the role passwords as root for the init script
    command: ["postgres"]
    environment:
      POSTGRES_DB: prks
      POSTGRES_USER: postgres                # the superuser, for the operator only
      POSTGRES_PASSWORD_FILE: /run/secrets/prks_db_admin_password
      POSTGRES_INITDB_ARGS: "--locale-provider=builtin --builtin-locale=PG_UNICODE_FAST"
    volumes:
      - pgdata:/var/lib/postgresql   # postgres:18 keeps PGDATA in /var/lib/postgresql/18/docker
      - ./docker/postgres/entrypoint.sh:/usr/local/bin/prks-db-entrypoint.sh:ro
      - ./docker/postgres/initdb:/docker-entrypoint-initdb.d:ro   # creates prks_owner (owns the database) and prks (runtime, in prks_runtime) (§9.4)
    secrets: [prks_db_admin_password, prks_db_owner_password, prks_db_password]
    healthcheck: {test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U prks -d prks"], interval: 5s, retries: 20}
  migrate:
    image: prks:latest
    command: ["python", "/app/prks_app.py", "migrate"]
    environment:
      PRKS_DATABASE_URL_FILE: /run/secrets/prks_owner_database_url   # the schema owner: only migrate applies the schema
      PRKS_STORAGE: /data
    volumes: [./data:/data]        # migrate takes root.lock shared and bumps the root marker
    secrets: [prks_owner_database_url]
    depends_on: {db: {condition: service_healthy}}
  web:
    image: prks:latest
    command: ["python", "/app/prks_app.py", "serve", "--host", "0.0.0.0"]
    environment: &prks_env
      PRKS_DATABASE_URL_FILE: /run/secrets/prks_database_url   # the runtime role: verifies the schema, never applies it
      PRKS_STORAGE: /data
    ports: ["${PRKS_PUBLISH_HOST:-127.0.0.1}:8080:8080"]
    volumes: [./data:/data]
    secrets: [prks_database_url]
    depends_on: {migrate: {condition: service_completed_successfully}}
    healthcheck: {test: ["CMD", "python", "-c", "…GET /readyz…"]}
  worker:
    image: prks:latest
    command: ["python", "/app/prks_app.py", "worker"]
    environment: *prks_env
    volumes: [./data:/data]
    secrets: [prks_database_url]   # Compose grants a secret only to services that list it
    depends_on: {migrate: {condition: service_completed_successfully}}
volumes: {pgdata: {}}
secrets:
  prks_db_admin_password: {file: ./secrets/db_admin_password}
  prks_db_owner_password: {file: ./secrets/db_owner_password}
  prks_db_password: {file: ./secrets/db_password}
  prks_owner_database_url: {file: ./secrets/owner_database_url}
  prks_database_url: {file: ./secrets/database_url}
```

(Illustrative; `docker-compose.yml` is the final file.) Rules:

- **Database volume.** From PostgreSQL 18 the official image keeps `PGDATA`
  at `/var/lib/postgresql/<major>/docker` and declares its volume at
  `/var/lib/postgresql`. The named volume must be mounted at
  `/var/lib/postgresql`, never at the pre-18 `/var/lib/postgresql/data`, or
  the cluster lands outside the volume (or the image refuses the old layout).
  The versioned subdirectory also lets a later `pg_upgrade` container see both
  majors in one volume. The deployment smoke test proves persistence:
  `up` → bootstrap and write data → `down` → `up` → data present, and again
  after `down` plus container removal and recreation (volume kept).
- Loopback publish stays the default. Remote exposure requires deliberate
  configuration and HTTPS through a reverse proxy, documented with
  `PRKS_PUBLIC_ORIGIN` and `PRKS_TRUSTED_PROXIES`.
- Secrets come from files (`*_FILE` variables), never from the image, logs,
  backups or client-readable APIs (#612).
- **Health**: `/healthz` (process alive, no I/O) and `/readyz` (pool can
  borrow, schema current, storage bound and paired, setup state). Neither
  reveals configuration.
- **Graceful stop**: on SIGTERM, `web` stops accepting, finishes in-flight
  requests within a deadline and closes the pool; `worker` stops claiming,
  finishes or releases its job lease. Compose `stop_grace_period` covers the
  deadline.
- **Upgrades**: `migrate` runs before `web`/`worker` start; both refuse to
  run against a schema newer or older than their code. Only `migrate`
  holds the schema owner's URL, so the one-shot `migrate` is the only
  runner; every service start bumps the start generation once (§11.1).
- **Database volume capacity.** The deployment documentation tells the
  operator to monitor free space on the PostgreSQL volume, which PRKS
  cannot see (§11.4, "Database capacity"). It recommends keeping free at
  least twice the database's size plus `max_wal_size` (1 GB by default),
  because a restore stages one copy of a Library's rows and R4 writes
  another before the old rows are vacuumed. It also says what to do when
  the volume fills: free space, restart `db` if it stopped, and let PRKS
  clean up the failed restore.
- **At most one database ever runs against a root.** Every copy of the
  database (an upgraded cluster, a reloaded dump, a moved volume) keeps the
  original's `storage_root_id`, so the pairing check cannot tell them apart
  (§7.5, risk R20). The start generation and token (§11.1) count
  starts, not writes: they refuse a database copied before the last start
  whose marker write completed, or one whose generation another database
  reached separately, but not a copy taken while PRKS kept serving after
  that start (a volume snapshot or `pg_dump` taken with the stack up), so
  it does not guarantee that every stale copy is detected (risk R20).
  The deployment documentation therefore says: a database copy taken
  while PRKS is serving is not fenced, so it is never started against
  this root; it may only be started against its own root copy (the
  §11.4 disaster-recovery pair), never alongside the original's root,
  and rollback uses a copy pair taken offline (below); and once a
  copy has started against a root, the database it came from is retired,
  because the copy's orphan sweep may already have deleted objects that
  only the old database still references. Retiring is an action, not a
  state: after the new cluster has started, the operator moves the old
  major's data directory out of the volume (or deletes it), or keeps it
  only next to the root copy taken with it. A copy-mode `pg_upgrade` or a
  dump reloaded into the next major leaves the old cluster startable in the
  same volume (see "Database volume"), so the documentation says plainly
  that reverting the image tag is **not** a supported rollback. Rolling
  back means one of two things, both prepared before upgrading:
  - restore the old data directory together with the copy of the root
    taken at the same moment, both offline; or
  - restore a format-2 backup into a fresh instance with its own new root.
    It is never restored into the old database on this root, because that
    means starting the old database here first.

  A copy meant to run alongside the original gets its own copy of the
  root. The documentation warns in plain words that running two copies of
  the database against one root at the same time can **permanently delete
  files**: each copy's orphan sweep removes objects only the other
  references, and PRKS cannot detect it (risk R20).
- PostgreSQL tuning stays at image defaults plus documented
  `shared_buffers`/`work_mem` guidance; nothing is required for correctness.

### 12.4 Diagnostics

Performance diagnostics stay process-local and privacy-safe, now labelled by
process role. New aggregate counters: pool wait time and exhaustion count,
job queue depth and age by kind, failed jobs, migration version. No SQL
parameters, search terms or library metadata are recorded.

The job counters and queue depth are served to the Library owner at
`GET /api/diagnostics/jobs` (contract
`getJobDiagnostics` in `docs/api/openapi.json`, operator notes in
`docs/job-worker.md`).

---

## 13. Tests, gates and what is retired

### 13.1 Test infrastructure

- **Local**: `PRKS_TEST_DATABASE_URL` points at a disposable PostgreSQL 18
  (a `scripts/test-postgres` helper starts `postgres:18` in Docker with the
  builtin locale on a random port, or reuses a running one). The test harness
  **refuses** any URL whose database is not created by the harness: it
  creates `prks_test_<run>` databases itself and marks them
  `instance.testing = true`, so a misconfigured URL cannot touch a real
  library. This is the PostgreSQL equivalent of `PRKS_TESTING` containment.
  The URL's role must be able to create roles and databases: each run
  creates `prks_test_<run>_owner`, a role without `SUPERUSER` or
  `BYPASSRLS`, makes it the owner of every database it creates, connects as
  it so row-level security applies, and drops it with the last database.
- **Template database**: the run creates `prks_test_template` from the schema
  files once; each test class gets `CREATE DATABASE … TEMPLATE
  prks_test_template` (tens of milliseconds) and drops it afterwards. Tests
  that only read may share one database; tests use a fresh temporary data
  root.
- **E2E**: seeded templates become seeded template databases plus a copied
  data root; each `AppServer` gets its own database cloned from the seed
  template.
- **CI**: `test-gate.yml` and `e2e-gate.yml` start a disposable PostgreSQL 18
  server with the builtin locale through the `.github/actions/postgres` step.
  It pulls the `docker-compose.yml` digest with `scripts/ci/pull_postgres.sh`,
  which falls back to mirrors when Docker Hub refuses. Jobs MUST NOT use a
  `services:` container: it cannot fall back. A nightly or label-triggered
  matrix adds PostgreSQL 19 once it is released.
- **Answers**: the recorded SQLite answers are retired (#1426). Each
  family's PostgreSQL tests spell out the fields they check
  (`tests/pg/answers.py`): a dict in the expected value names only the keys
  it checks, so a new field on a row does not break them.

### 13.2 New gates

| Gate | Replaces | Checks |
| --- | --- | --- |
| Schema snapshot (`check_pg_schema.py` + test) | (new) | fresh schema equals snapshot; after 1.0, migrated equals fresh, migrations append-only and unedited |
| Persistence boundary | (new) | `psycopg` imported only in `backend/db/` and `backend/domain/`; no SQL strings in `backend/web/`/`backend/api/`/`backend/sync/` |
| Revision ownership | discussion #583 option (a) | DML on revisioned tables only in `backend/domain/`; FKs into revision-owning rows are not `ON DELETE CASCADE` unless listed with the command that tombstones them |
| Isolation declared | (new) | every command declares its isolation level; no command that adds rows to a listed peer table declares READ COMMITTED (§7.1); a tag added to the source during a tag merge either lands on the target or makes the merge retry |
| Text identity vectors | (new) | Python, SQL and TypeScript agree on every vector |
| Library isolation | (new) | two-Library API sweep (§13.3); every `library_id` table forces the `library_isolation` policy; instance-scope callers are allowlisted (§9.4) |
| Correlated catalogue counts | kept, re-justified | PostgreSQL often decorrelates, but not always; keep the ratchet and re-baseline its allowlist with `EXPLAIN` evidence during the family ports |


### 13.3 New test classes

- Concurrency interleavings (§7.6).
- Two-Library isolation: every route family, with IDs from Library A used
  in a Library B session, must 404 or 403 and leave A unchanged.
- Restore fault injection at each phase R0–R5 of §11.4, including a crash
  during object staging, between R2 and R4 (flag cleared by recovery, data
  untouched) and immediately after COMMIT.
- Restore reuse vs cleanup: a pending cleanup claim for key K whose settle
  runs while R1 reuses K → either settle sees the `restore_run_objects` row
  and keeps K, or R1 finds K gone and rewrites it; R4 never commits a locator
  to a missing object.
- Restore archive containment: archives with an absolute, drive, `..`,
  backslash or duplicate member, a symlink entry, too many entries, a
  declared size over the cap or the free space, a member whose compression
  ratio is over the cap or whose stream is longer than declared, or a member outside the
  layout or missing from the manifest are refused in R0, and nothing is
  written outside the staging directory.
- Processing queue (§11.5): concurrent uploads with one idempotency key
  create one item and leave the loser's object to cleanup; an idempotent hit
  and an early refusal close the connection without reading the body, and
  the next request on a new connection is unaffected; a client disconnect,
  a short body and a kill before the insert leave no visible item and an
  object the sweep collects; upload, delete, then a retry with the same
  key (also racing the delete) returns the deleted marker and creates
  nothing; two imports of one item, an import racing a
  delete, an edit or a Tag merge, and a Work merge or delete after import
  each leave exactly one outcome, and a retry against a deleted Work reports
  it; cleanup and sweep running through upload, import and delete never
  remove a referenced key and never keep one after release; a batch with
  one failing item imports the others; an edit after a delete or an import
  is refused; a same-key upload whose conflicting winner is deleted before
  it resolves answers `PROCESSING_ITEM_DELETED`; a backup taken with
  queued, imported and deleted items restores all three, and a restored
  marker still reserves its upload key; a non-linearized PDF previews with `Range`.
- Restore identity side effects: after a crash between R1 and R4,
  `prks.devices` is unchanged; after R4 every new device exists exactly once.
- Restore staging vs sweep: an orphan sweep run during a stalled R1 older
  than the grace period records no claim for staged keys; after the run
  fails they become orphans; after it commits they are referenced.
- Stalled write vs sweep: an ingest and a rewrite (re-linearization or
  replace), each paused after writing its new key, past the grace period,
  while a sweep claims and settles that key, fail cleanly at the adoption
  check and commit no reference; a claim settled after their commit keeps
  the object.
- Restore staging isolation: building and loading `restore_<id>` leaves the
  live schemas' catalog snapshot unchanged; a staged child whose parent is
  missing from the archive is refused in R1 even when that parent still
  exists live; a restore into a new instance and ledger rows from a new
  device both pass the R1 key checks; an archive whose schema fingerprint or
  column list differs from the live database (same schema version) is
  refused in R0 with a message, not a raw `COPY` error.
- Backup table classification: every library-scoped table is on exactly one
  of the content and excluded lists; a restore leaves memberships and
  sessions untouched.
- Long maintenance sessions: a backup whose object copy outlasts the
  request-session idle timeout completes with its snapshot and objects lock
  intact; the R3 drain waits past 5 s for a slow in-flight command and aborts
  cleanly only at its own drain timeout. With a short drain timeout and a
  command that never finishes, the drain fails with `lock_not_available`
  at that timeout (so the test fails if `SET LOCAL` ran outside a
  transaction and had no effect), the connection's `lock_timeout` is back to
  its session value afterwards, and the restore connection holds no advisory lock
  once the abort finishes.
- Restore lease fencing: stall a restore between R2 and R3 past its lease,
  let recovery clear the flag and admit writes, then resume it: it aborts in
  R3 and the admitted writes survive; recovery cannot clear the flag of a
  restore that holds the R3 lock; recovery run on a pooled worker connection
  holds no advisory lock after its transaction ends, and the next command on
  that Library takes its shared lock at once.
- Restore exclusion interleavings: a write in flight at R2 finishes before
  R4; a write after R2 gets `MAINTENANCE`; a cleanup
  batch and an orphan sweep during restore are skipped; a running backup
  makes restore wait or abort cleanly; a backup during maintenance is refused;
  a restore that aborts after R3 holds none of its three locks, and an
  import of the same Library then succeeds.
- Restore into a **new instance** with real acknowledged, replayed and
  pending sync operations: every user and device reference resolves, a
  replay of an already-ledgered `op_id` returns its stored result, a device
  ID another user here also has maps to the mapped user's own device, and
  the full foreign-key and integrity check passes.
- Portable archives: restore golden archives after a column type change and
  on each supported PostgreSQL major (from 1.0, every released version).
- Jobs: kill a worker after claim → lease expiry → exactly one reclaim →
  idempotent completion; the stale worker's completion updates nothing; a job
  exhausted by repeated crashes ends `failed` and frees its singleton key.
- Retry versus duplicate: while job A runs, enqueue a twin B with the same
  `dedupe_key`; A's handled failure cancels A (no `23505` reaches the caller),
  B runs once; without a twin, A returns to `queued` with backoff.
- Singleton jobs: two concurrent workers and several queued jobs with one
  `singleton_key` → never two running, the race loser retries without error
  and claims another key or nothing, a job queued during a running singleton
  waits and then runs.
- Restore fencing: restore an older snapshot while a long heartbeating job
  and a pending browser edit exist → the job's later commands and completion
  are refused, the browser edit gets `LIBRARY_EPOCH_CHANGED` and its text
  appears in review-only recovery, an already-ledgered `op_id` still replays,
  and no row of the replacement state changes.
- Restore crash after commit: kill the process immediately after R4 COMMIT →
  after restart the rebuild job is queued and runs, search reports
  `rebuilding` until it finishes and then passes the parity checks, and no
  stale `derived` row of the replaced Library is ever returned.
- Object lifecycle: rewrite produces a new key; claims for old keys; backup
  during cleanup; orphan sweep grace period.
- Search parity (§8.7) and identity vectors (§8.1).
- Bootstrap: empty install, repeated bootstrap, token expiry, takeover
  attempt after `ready`, restore not triggering bootstrap.
- Root claim and start generation (§11.1), with fault injection between
  each pair of writes:
  - bootstrap killed after the `bootstrapping` commit, and again after the
    marker claim: no process serves, and retrying bootstrap completes
    with both generations at 1 and the marker naming the instance;
  - a second empty database pointed at the root after the claim, with no
    object written yet, is refused by bootstrap and the marker is
    unchanged;
  - bootstrap killed after the `bootstrapping` commit, then retried (or
    run concurrently) with a different, empty root: the retry is refused
    before it claims anything, and the other root's marker stays
    unclaimed;
  - generations reached separately: a copy's `migrate` killed after its
    database bump commits, the original restarted and bumped, then the
    copy started again: the copy is refused (equal generations, different
    tokens), and a database two or more ahead of the marker is refused;
  - a copy's `migrate` killed after its database bump commits, then the
    original's `worker` restarted without `migrate` and storing an
    object, then the copy started again: the restart moved the marker, so
    the copy is refused;
  - two empty databases claiming one root, with a barrier holding the
    first claim between its marker re-read and its write: the second
    claim waits on the claim lock, then is refused, and exactly one
    database reaches `ready`;
  - a copy of a database taken while it was `bootstrapping`, retried
    after the original became `ready` and either bumped the marker or
    stored an object, is refused, and the marker's generation and
    objects are unchanged;
  - `migrate` killed after the database bump commits and before the
    marker write: `web` and `worker` started next reconcile the marker
    before `/readyz` reports ready, and a copy of the database taken
    before that bump is then refused;
  - first-run Compose: a `worker` started before bootstrap claims no job
    while setup is `unconfigured` or `bootstrapping`, and once bootstrap
    completes it runs the start check (refused if its root is not the
    claimed one) and bumps before its first job;
  - a marker write that fails during `web`'s reconcile leaves `web` not
    ready without holding the start key: a `worker` started next gets
    past the lock;
  - a relocated root keeps `instance_id`, `start_generation` and
    `start_token`, and `web`, `worker` and admin commands start against
    it after the move; P10 cleanup of the retired source removes
    `root.claim` with `root.lock` and leaves no maintenance directory
    behind;
  - a marker that cannot be written during reconcile keeps the process
    not ready;
  - a recreated database volume: bootstrap refuses the used root and its
    objects stay untouched.
- Session and CSRF: missing/mismatched Origin, cross-site `Sec-Fetch-Site`,
  expired session pauses (does not drop) the browser queue (E2E).
- Pool exhaustion and database restart (connection loss mid-request returns
  503 and is not ledgered).

### 13.4 Retirement checklist

Done (#641). Every retired SQLite test module was listed with the
PostgreSQL tests that replace it or the reason none does; the listing was
deleted with the recorded answers (#1426) and stays in git history.

**Rule for deleting a test**: a SQLite-specific test is deleted only in the
PR that adds the PostgreSQL test covering the same guarantee, and the PR
description lists the pairs. Guarantees with no PostgreSQL meaning (WAL
checkpointing, rowid preservation) are listed as retired with the reason.

---

## 14. Risk register

| # | Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- | --- |
| R2 | Acknowledged-save or recovery guarantee broken by the auth/session change (an expired session drops queued intents) | Medium | Critical | §10.4 rule, E2E for session expiry mid-queue, #465/#466 suites unchanged and required |
| R3 | Unicode identity changes merge names users consider different (or vice versa) | Medium | Medium | Shared vectors (§16, decision 3), no diacritic folding in identity, NAME_TAKEN instead of silent merge |
| R4 | `casefold` cannot be used in an IMMUTABLE generated column | Low | Low | Fallback in §8.1 |
| R5 | Write amplification from immutable objects on frequent annotation saves | Medium | Medium | Measure with large PDFs; debounce materialization per Asset |
| R6 | Restore of a large Library holds a long SERIALIZABLE transaction | Medium | Low | Restore already runs in maintenance mode; staging happens before the transaction; measure on a synthetic large Library |
| R7 | Pool exhaustion when HTTP threads outnumber database connections | Medium | Medium | 503 with Retry-After, pool metrics, configurable size; `PRKS_HTTP_THREADS` is sized against `PRKS_DB_POOL_MAX` (`docs/http-server.md`) |
| R9 | HTTP server unsuitable for an exposed 1.0 deployment | Medium | High | The stdlib server was replaced by Uvicorn with PRKS's own ASGI adapter, with request-head, header and body limits and a bounded thread pool (#1329, `docs/http-server.md`); an HTTPS reverse proxy stays recommended for the internet, or PRKS's own TLS (`docs/https.md`) |
| R10 | Tests become slow or flaky with a database service | Medium | Medium | Template databases, per-class databases, no shared mutable fixtures |
| R11 | Agents run tests against a real database | Low | Critical | Harness-created databases only, `instance.testing` flag, refusal on mismatch (§13.1) |
| R12 | `unaccent` rules wrong for Greek/Serbian | Medium | Low | Parity vectors; optional PRKS rules file (§16, decision 4); the folding check rebuilds search data when the rules or the server release change (§8.6) |
| R14 | Browser data from pre-0.8 lost at cutover | Low | High | §10.3: pre-1.0, the old stores are never read and never deleted |
| R16 | An archive becomes unreadable after a PostgreSQL major or column-type change | Medium | Critical after 1.0 | Text `COPY` with interchange types (§11.4); golden archives restored in CI on every supported major |
| R17 | A restore races ordinary writers, jobs or cleanup | Medium | High | Committed maintenance flag, maintenance lock drain, objects lock (§11.4); interleaving tests (§13.3) |
| R18 | Work begun before a restore (a running job, an open tab, a browser outbox) is applied to the restored Library | Medium | High | Library `epoch` checked by every command, job claim and job transaction; older-epoch browser rows go to review-only recovery (§10.4, §11.4); restore-fencing tests (§13.3) |
| R19 | The PostgreSQL volume fills during restore staging | Low | Medium | Accepted by the maintainer: no disk-space probe or headroom setting in 0.8; R1/R4 roll back, the failure is reported, cleanup is idempotent, and deployment docs cover monitoring and headroom (§11.4, §12.3) |
| R20 | Two databases run against one data root, at once (a copy started alongside the original) or one after the other (the old cluster restarted after an upgrade or volume move), and one finds objects the other's orphan sweep deleted | Low | Critical | Accepted by the maintainer as a documented deployment limitation of 0.8, covering both concurrent database copies and sequential use of stale copies the start generation cannot distinguish: one canonical database per root, such copies unsupported and not technically prevented, no continuous marker recheck, heartbeat, write-time or cross-database fencing. The pairing check refuses any database paired with another root, the root claim, serialized by the claim lock, refuses an independently bootstrapped database (the marker names another `instance_id`), and the start generation and token refuse a database started after a newer copy has run against the root, including one whose generation another database reached separately (§11.1); copies running at the same time are not detected, and neither is a copy taken after the last start whose marker write completed (the generation counts starts, not writes, §11.1); the deployment docs say at most one database ever runs against a root, a database copy taken while PRKS is serving is only ever started against its own root copy (§11.4), the old cluster's data directory is moved out or deleted once a copy has started, reverting the image tag is not a rollback, and rollback uses a root copy taken with the old data directory or a format-2 backup restored into a fresh instance (§12.3); the shared `root.lock` fences only exclusive tools (§7.5) |

Security threats and their residual risk are in `docs/threat-model.md`; ASVS 5.0.0 status is in `docs/asvs-verification.md`.

Dependencies: #60 (model, unchanged in meaning), #311 (Phase B done; D–E later), #612 (bootstrap and configuration
inventory), #45 (contract versioning, auth scheme in OpenAPI), #46 (packaging
of a bundled PostgreSQL for desktop, after 1.0), #57 (history builds on actor
attribution), #66 (ledger retention), #67 (route extraction), #476 (cross-tab
ack coherence stays its own decision).

---

## 15. Implementation sequence

### 15.1 Strategy

Done. PostgreSQL was built beside SQLite family by family, behind a facade
and parity tests, then switched and SQLite deleted in one release (PG22).
The slice plan, dependencies and acceptance criteria are in git history.

### 15.2 Ownership by family

Each family owns its domain package, its schema file and its route module,
so concurrent changes to different families do not touch the same files:

| Family | Domain package | Schema | Routes |
| --- | --- | --- | --- |
| Foundation | `backend/db/**` | `000_*`–`010_*`, `800_library_isolation.sql` | |
| Identity | `backend/domain/identity/**` (incl. `root_pairing.py`, §11.1); `claim_root`, `bump_start_generation` in `backend/storage/root_marker.py` | `020_identity.sql` | `api/session.py` |
| Jobs | `backend/jobs/**` (handlers belong to their families) | `030_jobs.sql` | |
| Works | `backend/domain/works/**` | `100_works.sql` | `api/works.py` |
| People | `backend/domain/people/**` | `110_people.sql` | `api/persons.py`, `api/person_groups.py`, `api/work_roles.py`, `api/publishers.py` |
| Organization | `backend/domain/organization/**`, `domain/saved_views`, `domain/settings` | `120_organization.sql` | `api/tags.py`, `api/folders.py`, `api/playlists.py`, `api/saved_views.py`, `api/settings.py` |
| Research | `backend/domain/research/**` | `130_research.sql` | `api/concepts.py`, `api/positions.py`, `api/arguments.py`, `api/research_notes.py` |
| Research Projects | `backend/domain/projects/**` | `180_research_projects.sql` | `api/projects.py` |
| Passages | `backend/domain/passages/**` | `190_passages.sql` | `api/passages.py` |
| Annotations, objects | `backend/domain/annotations/**`, `backend/domain/objects/**` | `140_annotations.sql`, `150_objects.sql` | `api/annotations.py` |
| Processing | `backend/domain/processing/**` | `160_processing.sql` | Processing routes |
| Search | `backend/domain/search/**` | `200_derived_search.sql` | `api/search.py` |
| Maintenance | `backend/domain/maintenance/**` | | backup and restore routes |

Sync handlers live in `backend/sync/handlers/` with their family. Shared
one-line registrations (schema snapshot, sync registry) are the only common
edits.

### 15.3 Slices, dependencies and acceptance criteria

Done; see git history.

---


## 16. Maintainer decisions

Approved with #619. Numbers are stable; other sections cite them.

1. **Clean start (PG2).** No importer for pre-0.8 SQLite libraries and no
   format 1 archive import before 1.0.
2. **Immutable objects (PG14).** Approved; a debounced per-Asset
   materialization job is the fallback if write amplification is too high.
3. **Text identity (PG9).** NFC, whitespace collapse and full case folding.
   No NFKC and no diacritic folding for identity.
4. **Search folding.** `unaccent` for search, verified against the Greek and
   Cyrillic parity vectors (§8.7), with a PRKS rules file only if the
   defaults are wrong. Serbian Cyrillic and Latin find each other (#2223).
5. **Derived data (PG11).** Rebuildable indexes and extracted text live only
   in the separate `derived` schema of the same database, never backed up
   and always rebuildable.
6. **Authentication.** Password-based owner authentication with server-side
   sessions. No passwordless mode for normal deployments; the loopback-owner
   mode exists only for `--testing`.
7. **Library selection (PG17).** From the session in 0.8, carried in an
   explicit request context; #45 decides any versioned path shape.
8. **Entity IDs (PG7).** Prefixed text IDs are kept.
9. **HTTP server (PG20).** Settled. On 2026-11-19 the maintainer chose to
   replace the stdlib server rather than harden it (#1329). PRKS now serves
   through Uvicorn (§4.5, `docs/http-server.md`).
10. **Implementation planning.** Done (§15).
11. **Stale database copies (R20).** Accepted as a documented deployment
    limitation for 0.8. A data root is supported by one canonical
    PostgreSQL database at a time; copies running against one root, at once
    or one after the other in a way the start generation cannot
    distinguish, are unsupported and not technically prevented. The
    `storage_root_id` pairing and the start generation (§11.1) stay;
    upgrades, moves and rollbacks follow §12.3; no heartbeat, continuous
    marker recheck or write-time fencing is added.
12. **Files for Processing is a managed upload queue.** Browser upload only;
    queued PDFs are immutable `asset-objects` keys referenced by
    `processing_items` and counted by the object lifecycle; import is one
    database transaction that hands the key to the new Asset. Uploads are
    not linearized, because the bundled viewer loads whole files. Imported
    and deleted items stay as markers indefinitely, so a retry never creates
    a duplicate Work, reports a deleted one, or recreates a deleted item
    (§11.5).

The compatibility boundary stays **v1.0.0**: before it, backend APIs,
schemas and implementations may be replaced without prerelease
compatibility; from it, supported upgrades preserve released user data.
