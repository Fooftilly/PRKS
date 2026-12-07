# Developer Reference

This page collects detailed contributor commands that are useful to humans working on PRKS but are too deep for the project README.

The authoritative contributor/agent rules remain in [AGENTS.md](https://github.com/Fooftilly/PRKS/blob/master/AGENTS.md). UI rules remain in [DESIGN.md](https://github.com/Fooftilly/PRKS/blob/master/DESIGN.md).

## Typed API boundary (#180 / #45)

Each route declares its contract (request body, parameters, replies by
status) on its row in `backend/api/<family>.py`, with Pydantic models from
`backend/api_contract/`. One OpenAPI 3.1 document is built from the route
table: `GET /api/openapi.json` serves it and `docs/api/openapi.json` is its
checked-in copy (`python scripts/write_openapi.py`; `tests/test_openapi_document.py`
fails when it is stale). A route without a contract fails the build (#1431). See
[docs/api-contract-boundary.md](https://github.com/Fooftilly/PRKS/blob/master/docs/api-contract-boundary.md)
for the pattern, the error envelope and the openapi-core / Schemathesis notes.
`npm run openapi:types` reads the checked-in document and writes the
compile-time module `frontend-app/src/api/generated/openapi.ts`. It does not
read a live server.

On a pull request, the Unit / API / contract job also compares the document
with the one at the pull request's base (`scripts/ci/openapi_breaking.py`). Its
job summary lists removed paths and operations, removed 2xx responses, 2xx
response fields that are removed or no longer required, and request fields
or bodies that are newly required. The list is advisory before 1.0 and never
fails the pull request. A docs-only pull request skips the report. The report
does not cover changed types, enums, formats, parameters or other status
codes. A dropped response alternative and an added request alternative are
not reported, because neither breaks an existing client. A `oneOf` /
`anyOf` place whose alternatives it cannot match is listed under "The
comparison is incomplete here"; review those places by hand. No
report, or an incomplete one, is not proof of compatibility. Locally:
`python scripts/ci/openapi_breaking.py --base "$(git rev-parse origin/master)"`. `--base` takes a commit id only.

## UI design

`DESIGN.md` is authoritative for PRKS visual and interaction work. New UI primitives must be specified there and shown in `tests/browser/design_system.html` before they are used in production. Do not treat a generic design skill as a license to replace Inter, round the chrome, or add decorative surfaces.

Open the gallery (both themes) from the fixture server:

```bash
python tests/browser/serve.py
```

Then open the printed origin’s `/tests/browser/design_system.html?theme=light` and `?theme=dark`.

## Development and tests

Install both requirement files first. The unflagged unit suite always preflights
`openapi-core` from `requirements-dev.txt` (Playwright is only needed for `--e2e`):

```bash
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt -r requirements-dev.txt
./.venv/bin/python run_tests.py          # unit/API/structural/Node (no Chromium)
./.venv/bin/python run_tests.py --e2e    # real Chromium + real PRKS server (full gate)
./.venv/bin/python run_tests.py --all    # unit suite, then E2E
./.venv/bin/python run_tests.py --ux-tour                    # UX interaction tour (see below)
PRKS_UX_RECORD=1 ./.venv/bin/python run_tests.py --ux-tour   # record every scenario for review
```

### Workflow lint status and branch protection (#651)

The `.github/workflows/actionlint.yml` workflow publishes the PR check
**`Workflow syntax and ShellCheck`**, inside the workflow named
`Workflow lint (actionlint + ShellCheck)`. GitHub's **required status check**
must use the **job check name**, not the workflow title.

On **every pull request targeting `master`**, the job runs a quick selector.
When `.github/workflows/**`, `.github/actions/**` or
`scripts/ci_workflow_lint_scope.py` changes, it downloads checksum-pinned
actionlint and ShellCheck, checks the SC2086 integration fixture, and fails on
lint findings. ShellCheck also checks the shell scripts of local actions, which
actionlint does not read. For a docs-only or unrelated
code PR, it reports **success** without downloading either tool. If the PR
merge/diff cannot be examined, it runs lint rather than silently skipping.

**Ruleset migration:** After observing both a workflow-edit PR (full scan)
and an unrelated PR (tool steps skipped but the job succeeds), open
**Settings → Rules → Rulesets → Default → Require status checks to pass**,
add `Workflow syntax and ShellCheck` from **GitHub Actions**, and preserve
every existing required check. An actionlint check is only truly
*merge-blocking* once this rule is enabled. Do not make the overall workflow
display name required; do not mark a path-filtered/missing job required.

**Maintainer verification:** On the current PR's **Checks** tab, open
`Workflow syntax and ShellCheck` and inspect the **Determine whether to run
workflow lint** step. An unrelated change should print `No workflow changes:
successful check without tool downloads.` and mark the install and lint steps
skipped. A workflow edit should print `Workflow lint selected.` and execute
those steps. Never assume a green check meant linting actually ran; note
which branch was exercised. The separate test
`python -m unittest tests.test_ci_workflow_lint_scope` covers both decisions
using synthetic local PR merge histories.

### SonarCloud

`.github/workflows/sonarcloud.yml` is CI-based analysis (Automatic Analysis is
off). Same-repository PRs get the scan alone, about a minute: findings, no
coverage. Coverage is measured on `master` only, and each test runs once a
night. The nightly "Master CI after merges" run (`master-ci.yml`) dispatches
the Test Gate when something merged. On that run only, the unit job and the
four `scripts/test-postgres` shards measure coverage with coverage.py while
they run the unchanged commands, and upload it. Pull request runs never
measure. After that run passed, master CI dispatches SonarCloud. Its Vitest
job runs the full suite with V8 coverage. The scan job finds the passed Test
Gate run of exactly its commit (`scripts/ci/sonar_coverage_source.py`), and
refuses to scan when a job of that run uploaded no coverage. When master moves
while the Test Gate runs, SonarCloud waits for the next night. When it moves
just before the SonarCloud dispatch, master CI cancels the new run and the next
night scans the new head. Coverage is kept
3 days: when SonarCloud needs a run and the Test Gate pass of the commit is
older than 2 days, or lacks a coverage artifact because a coverage step failed,
master CI runs the Test Gate again first. SonarCloud does not start when no
passed Test Gate run of the commit keeps every coverage artifact; master CI
names the run that lacks one. A release gate
does the same in its Test Gate job. Its scan waits up to 45 minutes for a
passed Test Gate run of the commit with all coverage. When a passed run lost
its coverage and no run of the commit is still going, the scan stops after
10 minutes. coverage.py
starts in every Python process through a `.pth` hook
(`scripts/ci/sonar_coverage_hook.py`) configured by
`scripts/ci/sonar-coverage.ini`; there is deliberately no root `.coveragerc`.
A failed coverage set-up or upload does not fail the Test Gate: the tests
still run, and the scan reports the missing coverage. The scan job combines
the data and is the only job that sees `SONAR_TOKEN`.
Fork and Dependabot PRs get no token and skip the scan. It is not a required
check.

Root `sonar-project.properties` sets test code (`tests/`, `frontend-app`
`*.test.*`, fixtures and `test-support/`), the vendored and generated
exclusions, and which code coverage applies to:
`backend/` + `prks_app.py` and `frontend-app/src`. New code on `master` is the
last 30 days (SonarCloud project settings).

### Optional SonarQube CLI (Claude Code)

Shared Claude Code secrets hooks (`.claude/settings.json`) and the project
SonarQube MCP server (`.mcp.json`, project key `Fooftilly_PRKS`) are **optional**.
They are not required to develop, test, or run PRKS.

To use them, install the [SonarQube CLI](https://docs.sonarsource.com/sonarqube-cli)
so `sonar` is on your `PATH`, then authenticate locally (`sonar auth login`).
No tokens are committed; `.mcp.json` only names the project.

- Hooks use a single shared bash-form launcher (`run_hook.sh`) that locates
  Python the same way PRKS does (`python3` on POSIX / Git Bash; then `python` /
  `py -3`), then calls `run_hook.py`. If `sonar` or a usable interpreter is
  missing, the hooks exit 0 and do nothing. Native Windows without Git Bash
  should install Git Bash or add the PowerShell launcher via
  `.claude/settings.local.json` (see `.claude/README.md`) — do not register
  both handlers in shared settings (Claude runs every match in parallel).
- `.mcp.json` always launches `sonar run mcp …`. Without the CLI, that MCP
  server fails to initialize — install Sonar, or disable/remove that MCP entry
  in your client. See `.claude/README.md` for the full agent-config notes.
- Machine-local overrides (`.claude/settings.local.json`, `.codex/`) stay
  gitignored.

Opt-in Claude Code skills (`/architect`, `/blast-radius`, `/encode-constraint`,
`/no-comments`, `/prks-review`, `/prks-test`, `/root-cause`, `/statechart`,
`/verify-feature`) and the read-only `prks-change-auditor` subagent live in
`.claude/skills/` and `.claude/agents/`. They run only when invoked and need no
Sonar setup; see `.claude/README.md`.

### E2E tiers (agent-friendly)

PRKS E2E is `tests/e2e/run.py` (Python unittest + Playwright), not npm Playwright.
See **E2E TESTING POLICY** in `AGENTS.md` for the authoritative agent rules.
Declarative feature/smoke/affected mapping: `tests/e2e/policy.py`.

```bash
# One test
python tests/e2e/run.py --jobs 1 tests.e2e.test_app.AppShellAndNavigationTests.test_app_loads_and_real_navigation

# One feature/domain group
python tests/e2e/run.py --list-features
python tests/e2e/run.py --feature graph --jobs 2 --no-pointer-capture
scripts/e2e feature sync --jobs 2

# Git-diff → likely feature groups (working tree vs HEAD; override with --base)
python tests/e2e/run.py --affected
python tests/e2e/run.py --affected --base origin/master

# Curated smoke (~9 essential tests)
python tests/e2e/run.py --smoke --jobs 2
scripts/e2e smoke --jobs 2

# Rerun only previous failures / fail-fast dev loop
python tests/e2e/run.py --last-failed
python tests/e2e/run.py --dev --feature tabs

# Full regression gate (final validation only; runner hard-limits at 1200s)
python run_tests.py --e2e
scripts/e2e full
python tests/e2e/run.py --jobs 4
# optional: timeout 1200 python tests/e2e/run.py --jobs 4
```

A smoke/feature/affected PASS is **not** a full-gate PASS. Reports print the tier.

`-e2e`, `-all`, and `-ux-tour` are the same flags. Unflagged `python run_tests.py` discovers tests under `tests/` and does not launch Chromium. It always forces `PRKS_TESTING=1` and `PRKS_STORAGE` to the repo’s `data_testing/` directory and clears `PRKS_FOR_PROCESSING_DIR` and `PRKS_LOG_FILE`. That is stricter than `python prks_app.py --testing`, which may honor an explicit safe `PRKS_STORAGE`. Neither path uses `./data` or container `/data`. `--ux-tour` is a separate, explicitly opt-in suite: it never runs as part of the default, `--e2e`, or `--all` modes.

## Project layout

| Path | Role |
| ---- | ---- |
| `DESIGN.md` | Authoritative UI visual/interaction contract. |
| `prks_app.py` | Only process entry: parses `--testing`, `--port`, `--host`, starts the server. |
| `backend/server.py` | Request handler behind the ASGI adapter (`backend/web/asgi.py`): static frontend, method dispatch, shared transport (host/origin, body limits, JSON/ETags). |
| `backend/api/` | Optional domain HTTP controllers extracted from `server.py` (parse/validate, invoke domain, map errors). First family: Saved Views. |
| `backend/db/` | PostgreSQL pool, transaction helpers, error mapping, and the `migrate` schema runner over `backend/db/schema/`. |
| `backend/library.py` | The PostgreSQL Library handle (database and storage) the routes hold; they call `backend/domain/` commands directly. |
| `backend/domain/` | Library commands and queries by area, identity and authorization, objects, backup/restore, search. |
| `backend/storage/config.py` | Frozen storage snapshot and env parser. |
| `backend/storage/paths.py` | Path derivation and testing-mode containment. |
| `backend/runtime/performance.py` | In-memory API/DB/span performance diagnostics. |
| `backend/pdf/pdf_annotations.py` | Canonical PDF annotation normalize/validate/reconstruct. |
| `backend/domain/research/research_markup.py` | Authoritative `[[concept:]]` / `[[argument:]]` parser. |
| `frontend/` | Static SPA (HTML, CSS, legacy JS, committed Vue bundle), PWA assets. |
| `frontend-app/` | Vue 3 + TypeScript source. Maintainer Node build only. |
| `frontend/vue/` | Committed Vite production bundle served by the Python app. |
| `frontend/js/request-coordinator.js` | Client request coordinator for ordinary same-origin `/api` traffic. Memory-only; not offline support. |
| `frontend/js/offline-store.js` | Disposable IndexedDB client cache (entities/lists/metadata). No DOM, no routing, no connectivity policy. |
| `frontend/js/offline-runtime.js` | Online/offline/reconnecting state, read-through cache policy, offline coherence domains, mutation guard. No canonical persistence of its own. |
| `frontend/sw.js` | Service worker: app-shell/static-asset availability plus a focused managed-PDF cache. Never queues API mutations. |
| `data/` | Default production data root: managed files only (gitignored). |
| `data_testing/` | Default testing data root (the testing database is PostgreSQL). |
| `tests/` | `unittest` modules. |

## Dependency consistency

PRKS separates **freshness discovery** (Dependabot / optional `python scripts/dependency_gate.py --check-latest`) from **consistency enforcement** (`scripts/dependency_gate.py`, fully offline):

| Mode | What it checks |
| ---- | -------------- |
| `--runtime` | Python min version + exact `requirements.txt` pins (used at `prks_app.py` startup) |
| `--unit-contract` | Runtime + pinned `openapi-core` only (unit/API contract discovery; no Playwright) |
| `--test` | Runtime + `requirements-dev.txt` (Playwright and openapi-core) |
| `--repo` | Inventory, npm package.json↔lockfile, vendor VERSION/SHA-256, PDF BUILD-MANIFEST hashes, `DEPENDENCY-MANIFEST.json`, SW cache revision, no CDN loaders |

`python run_tests.py` preflights `--repo` + `--runtime` + `--unit-contract` before unit tests; `--e2e` preflights `--test`.

Authoritative pins live in `requirements*.txt`, `tools/*/package.json`, the `Dockerfile` (`FROM python:X.Y` and direct `apt-get install` packages), and (for Inter) `frontend/vendor/inter/VERSION`. `dependency-inventory.json` references those sources — it does not duplicate version literals when an authoritative file already exists.

Rebuild vendored assets after changing a pin:

```bash
# Ordinary UI vendor (DOMPurify, EasyMDE, CodeMirror, Lucide)
(cd tools/frontend-vendor && npm ci && npm run build)

# Research Graph Cytoscape
(cd tools/research-graph && npm ci && npm run build)

# PDF viewer (EmbedPDF + React)
(cd tools/pdf-viewer && npm ci && npm run build)

# Vue application bundle (Node >=24.15.0 <25; writes frontend/vue/ and refreshes the dependency manifest)
(cd frontend-app && npm ci --ignore-scripts && npm run build)

# OpenAPI transport types (compile-time only; not part of the Vue bundle)
(cd frontend-app && npm run openapi:types)
```

`npm run openapi:types` writes `frontend-app/src/api/generated/` only. It does not change the Vue bundle or `DEPENDENCY_REVISION`. Each Vue or vendor build refreshes `frontend/vendor/DEPENDENCY-MANIFEST.json` and `frontend/sw.js`'s `DEPENDENCY_REVISION` so service-worker static/shell caches retire when vendor bytes, the Vue bundle, `frontend/js/workspace-model.js`, `frontend/js/work-route-projection.js`, `frontend/js/search-query-codec.js`, `frontend/js/tab-leave.js`, `frontend/js/owner-resource.js`, `frontend/js/editor-recovery.js`, or `frontend/js/route-model.js` change. Those classic scripts are built before that manifest is written. Inter is intentionally raw-managed (npm would alter the CSS/woff2 contract); update its `VERSION` + assets, then `python scripts/dependency_gate.py --write-manifest`.

## See also

- [Testing](Testing.md)
- [Dependencies and Vendoring](Dependencies-and-Vendoring.md)
- [Development Workflow](Development-Workflow.md)
