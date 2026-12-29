# Mutation outcomes and recovery (#822)

**Status: approved target for PRKS 1.0 (Option C on every ordinary mutation route).** The server contract is implemented. Client recovery comes family by family. A family gets automatic retry or a released ordering barrier only after its recovery contract is implemented and verified.

## 1. Rules

1. Every mutation keeps one identity across retries, reloads and reconnects.
2. A retry never duplicates an effect.
3. A dependent write waits until the outcome of the write before it is known.
4. A client tells three outcomes apart: confirmed success, confirmed failure and unknown.
5. Durable sync operations keep their own ledger (`docs/local-first-sync.md`). No second queue or ledger exists.
6. Each operation class has its own deadline: uploads, backups and long jobs are not ordinary writes.
7. Logs and diagnostics hold no request URL, entity id, body or user text.

## 2. Route outcome classes

Every mutation route (POST, PUT, PATCH, DELETE) declares `outcome` in its route row (`backend/web/routing.py`, `Outcome`). Building the route table refuses a mutation route without one. The OpenAPI document names the class of each operation in `x-prks-outcome`.

| Class | How a client learns a lost outcome |
| --- | --- |
| `keyed` | The request carries `PRKS-Request-Key`. The server records the outcome in the effect's transaction. The same key answers the recorded outcome. Closing the key decides an outcome that is still unknown. |
| `durable_op` | `POST /api/sync/operations`. The op id and the sync ledger decide it. |
| `idempotent` | Sending it again leaves the same state: it sets, replaces or removes, or a revision it names refuses a repeat. |
| `no_effect` | It changes no Library data (previews, lookups, diagnostics). |
| `unprotected` | No recovery contract yet. A client never resends it and never starts a dependent write while its outcome is unknown. |

`tests/test_web_routing.py` pins the `keyed` and `unprotected` sets. A route leaves `unprotected` when its family gains a contract. No route joins it.

## 3. The keyed request contract

`backend/domain/request_outcomes.py` owns the contract. Table: `prks.request_outcomes`, keyed by Library and request key, with row-level security like every Library table.

- The dispatcher reads `PRKS-Request-Key` for a keyed route. A missing key, a key that is not a UUID or two keys are refused `400 invalid_request`. The key names the route (`METHOD /pattern`) and a SHA-256 of the route, its path parameters and the JSON body.
- The dispatcher holds the key while the route runs (`held()`: a session advisory lock on the Library and key, on a dedicated connection outside the pool). A duplicate that overlaps the first request waits for it, so it never prepares files beside it.
- Inside the lock, the dispatcher reads the key's row (`recall()`) before the route runs. Another user's key is refused `REQUEST_KEY_REUSED` before its state is told. A closed key is refused `REQUEST_CLOSED`. A recorded answer is returned as a `200` before the route runs, with the epoch of the snapshot that read it. Admission authorizes a keyed route and the close route but leaves the epoch fence to them, as for a ledgered sync operation: a replay does not store a file again and is not refused by maintenance or by an epoch change. A restore keeps the outcome rows with the data they describe. An unused key meets the epoch and maintenance fence before the route runs.
- The command calls `keyed()` inside its own transaction. `keyed()` inserts the key's row first. The effect runs, and its answer is stored in the same row. The effect and its outcome commit or roll back together.
- A concurrent duplicate waits on the row's primary key. When the first transaction commits, the duplicate answers the recorded outcome and runs nothing.
- The same key with the same user, route and body answers the recorded outcome and changes nothing. This holds after a server restart: the row is in PostgreSQL.
- The same key with another user, route or body is refused `409 REQUEST_KEY_REUSED`.
- A refused or failed request rolls back its row. The key stays unused.
- The key lock uses one PostgreSQL connection outside the pool for each keyed request that runs. PostgreSQL `max_connections` MUST cover `PRKS_DB_POOL_MAX` plus `PRKS_HTTP_THREADS` for each web process, plus the worker pools.
- `POST /api/request-outcomes/{request_key}/close` decides the outcome. It waits for a request that holds the key, before it borrows a pooled connection. A recorded outcome is answered in any epoch. Only the `closed` row it inserts for an unused key meets the epoch and maintenance fence. The first writer of the row wins. A close that comes first makes a later request refuse `409 REQUEST_CLOSED` and commit nothing. A request that comes first makes the close answer `committed` with the route and the recorded answer. After a close, the outcome is final.
- The dispatcher refuses (500, logged by type and route) a keyed route that answers 2xx without recording its outcome.
- The recorded answer is the route's whole `200` body. A replay and a close return it as the original request did.
- Every user-visible effect of a keyed route commits in the keyed transaction. Example: `POST /api/works` puts the Work in its Playlist there. Work outside the transaction is limited to derived files (thumbnails), and it does not run on a replay (`RequestKey.replayed`).

Keyed routes: `POST /api/works`, `POST /api/works/import`, `POST /api/works/{work_id}/merge`, `POST /api/persons/{person_id}/merge`, `POST /api/saved-views`, `POST /api/citation-styles`.

A backup restores the outcome rows with their Library. A restore maps an unknown user to the restoring owner, so the key, not the user, is unique.

## 4. Client recovery state

| Family | Key kept across | Recovery |
| --- | --- | --- |
| Work and Person merge | Reload (merge repair record in IndexedDB) | An attempt whose answer was lost is closed after a grace period. `committed` repairs the cache; `closed` drops the attempt. |
| BibTeX and RIS import | The open review | A retry with the same key answers the first import. |
| Saved View create | The open page | An unanswered create holds its key and input, and the fields stay fixed. Save resends them. A refused resend closes the key: `committed` is the created view, `closed` is a confirmed failure. Leaving the dialog, or opening it again, closes the key. Until PRKS answers that close, the create stays held: the next create opening waits for the close, and shows the held create again if the close fails. A close that answers `committed` is reported at the next opening. A reload drops the hold. |
| Citation style import | The open Settings page | An unanswered import holds its key and file text. Retry, or picking a file with the same text, resends them. A refused resend closes the key: `committed` is the imported style, `closed` is a confirmed failure. Another file closes the held key first, and is not sent while that close fails. Each held key has one close: callers share it while it runs, a settled answer is kept, and a failed close is sent again by the next caller. The close shows its outcome (imported, or not stored) in place of the unconfirmed alert only while that import is still the held one; a later caller only reads the style list again. A file picked while an import was held, with the same text, is not sent again when that import's close answers `committed`. Retry, or the same file, waits for a running close and sends nothing once a close has answered, so a late resend never reopens a settled import. Closing Settings closes the key, also for an import answered after the close; a failed close keeps the hold. A reload drops the hold. |
| Processing import (one item, batch) | None: the item is the key | `idempotent`. The item lock answers a repeat with the Work the first import made (`200`, `created: false`). A form import names its draft revision and choices, and replays only an import that recorded them. The PDF create resends its import after a lost answer. |
| Work create (PDF) | One request | The key protects against a duplicate commit of one request. Retry with the same key after a lost answer is not built yet. |

Not built yet, per family: a deadline per operation class, a visible unknown state, and a held ordering barrier until the outcome is known. Until a family has them, the mutation lane keeps its current behavior: one write at a time, no deadline, no automatic retry.

## 5. Failure states

| Observation | What is known | Client behavior |
| --- | --- | --- |
| HTTP 2xx | Success | Settle with the answer. |
| HTTP 4xx | Confirmed failure: the transaction rolled back | Settle as refused. |
| HTTP 5xx | Unknown: the commit may have succeeded before the error (for example, `503 DATABASE_UNAVAILABLE` when the COMMIT acknowledgement is lost) | A keyed request resends with the same key or closes its key. Other classes follow their class. |
| Canceled before dispatch | Nothing was sent | Cancel. |
| Transport error after dispatch | The server may have committed | Unknown. A keyed request closes its key or resends it with the same key. Other classes follow their class. |
| Deadline with no answer | Unknown | As above. Dependent writes wait. |
| Close answers `committed` | Success, with the answer | Settle with that answer. |
| Close answers `closed` | The request never commits | Confirmed failure. Nothing changed. |

## 6. Verification

Tests for the server contract:

- `tests/pg/test_request_outcomes.py`: lost answer then replay, replay after a server restart, key reuse with another body, another user's key, close after commit, a request that arrives after its close, a failed request leaves its key unused, a replay does not repeat the follow-up.
- `tests/pg/test_works_import_api.py`: a concurrent duplicate waits for the first and runs nothing.
- `tests/pg/test_person_merge.py`: a close that waits for the merge answers `committed`; a merge that waits for the close is refused.
- `tests/test_web_routing.py`: every mutation route declares a class; the dispatcher's key rules.
- `tests/browser/run_ack_projection_write_selftest.js`: merge attempt recovery across reload.
- `tests/pg/test_citation_styles_api.py`: a keyed import replays, a closed key imports nothing, a refused import leaves its key unused.

Each family that gains client recovery adds: a request that never answers, a late success after the deadline, a late refusal, a second tab, a reconnect and a reload.

## 7. Related documents

- `docs/local-first-sync.md`: the durable operation ledger.
- `docs/agent-rules/frontend-requests.md`, section "Client request coordinator": the mutation lane.
