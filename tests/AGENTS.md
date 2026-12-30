# PRKS test agent instructions

These rules apply to test-only changes in addition to the repository-root `AGENTS.md`.

Tests encode production contracts, so a test-only change must also load the scoped instructions for the production domain it exercises:

- backend persistence, migrations, storage, backup/restore, indexing, API/domain behavior: read `backend/AGENTS.md`;
- legacy/runtime frontend, workspace bridge, settings, Saved Views, research surfaces, offline/PWA, sync, service worker, or client-cache behavior: read `frontend/AGENTS.md`;
- Vue 3 + TypeScript source/components/services under `frontend-app/`: read `frontend-app/AGENTS.md`; also read `frontend/AGENTS.md` when the tested behavior crosses the legacy/runtime bridge, workspace ownership, offline, or sync contracts;
- mixed backend/frontend contracts: read the backend guidance plus each applicable frontend scope;
- browser E2E work: also follow `tests/e2e/AGENTS.md`;
- UX Interaction Tour work: also follow `tests/ux_tour/AGENTS.md`.

Do not copy the full domain policies into tests. Load the smallest applicable scoped policy and the canonical documentation it routes to.

## Fixtures and answers

Tests build their Library as `backend.library.PostgresLibrary` and call domain commands directly; shared setup helpers live in `tests/<family>_fixtures.py`, and `tests/route_calls.py` `call_route` runs one route in-process. PostgreSQL tests spell out answers with `tests/pg/answers.py` and check only the keys they name, so add a field without touching unrelated tests.

## What a test must prove

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

- A test MUST run the behavior it checks. It MUST NOT search product source
  for text to prove behavior: a commented-out call still matches.
- A source check MAY enforce a ban or a boundary, such as a forbidden import.
  It SHOULD be one lint, invariant or tree-wide check, not one per feature.
- A regression test MUST fail without its fix. The PR MUST say so.
- When code is deleted, delete its tests in the same PR. Do not add a test
  that only checks that a deleted name stays deleted.
- When a refactor that keeps behavior breaks a source-text test, replace the
  test with one that runs the behavior, or delete it. Do not update the string.
- Product code MUST NOT change only to satisfy a source-text check.
- A test that fails on two unrelated branches gets an issue that names the
  cause. A rerun is not a fix.
- One Node selftest has one Python wrapper.
- To test the classic scripts together (`frontend/js`), open the page in Vitest
  with `frontend-app/src/test-support/classic-page.ts`.
- A test SHOULD NOT wait for real time. A Node selftest whose code uses timers
  installs `tests/browser/lib/virtual_time.js` before it loads that code.

## Code Review Rules

- A regression test must reach the changed production behavior, assert the
  relevant outcome and fail when that contract is broken. Flag fixtures,
  mocks, assertions or skipped paths that conceal the defect.
- Check important failure, retry and competing-operation cases where the
  changed contract requires them. Use the smallest test layer that proves
  the behavior, following the scoped production and browser policies.
- Flag removed or weakened coverage without a demonstrated equivalent
  replacement, inflated timeouts or retries that merely hide failures,
  and tests that can reach live storage or share unsafe mutable state.
