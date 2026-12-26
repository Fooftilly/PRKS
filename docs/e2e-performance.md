# E2E performance

How per-test E2E cost is measured and what the rules are for changing it. Suite-level policy (tiers, sharding, cadence) is in `tests/e2e/AGENTS.md`. The investigation log that led here (#740, #761-#776, #992, #993) is in this file's git history.

## Where a test spends its time

Each browser test:

1. creates fresh temporary storage and a fresh PostgreSQL database, seeded through the domain commands (`tests/e2e/postgres_identity.py`);
2. launches a fresh `prks_app.py --testing` process and polls it until ready. The process is forked from `tests/e2e/server_zygote.py`, which has only imported the server's modules, so the test does not pay for the interpreter start and the imports. A coverage-map recording run, or a platform without Linux pidfds, starts `python prks_app.py` instead;
3. opens a fresh browser context and installs the `PageCollector` (page errors, console errors, failed requests, 5xx answers and requests to another origin). Chromium is launched with `network_guard_proxy()`, so a request to a non-loopback host fails inside the browser. The collector aborts a request to another loopback origin with a route that matches only those URLs;
4. loads `/#/folders` and waits for the real shell (`#sidebar`, `.prks-folder-library`, the canonical hash);
5. runs the scenario, then closes the context and stops the server with `AppServer.stop_later()`: it sends SIGTERM and leaves the process exit, the database drop and the temp cleanup to a background thread, so they overlap the next test (normally one teardown at a time, though one that outlives its join can overlap the next; a failed one is raised by the next stop or the module cleanup, naming its test, and `--last-failed` reruns that test too). On a signal or a parent exit, `stop_all_servers()` sends SIGTERM to every live server, then waits for the background teardowns and stops the rest within one 15 s budget, under the parent's 20 s. A server whose teardown is still running stays that teardown's: it is killed, never stopped a second time from another thread.

Chromium is reused per module. Per-test storage, database, server and context isolation is deliberate and stays: it prevents order dependence and cross-test leaks.

Measured costs that drove past decisions: server start, server stop and app readiness dominate fixed per-test cost (CI profile of all 861 tests, November 2026: 4.6 s per test, of which app readiness 0.68 s, server start 0.38 s, server stop 0.38 s, database provision, seed and drop 0.22 s; moving the stop off the test cut a local 21-test run by 16%); bundling classic scripts cut app readiness by about 7% (shipped as the classic bundle).

## Timing baseline

`tests/e2e/timing-baseline.json` holds calibrated exact test-ID weights plus `module.*` / `module.Class.*` fallbacks, so fresh checkouts schedule shards sensibly. At schedule time machine-local `.tests/e2e-timings.json` exact IDs override it. The baseline is never copied into `.tests/` and never appears in the slowest-tests report. It is scheduling metadata, not a speed claim.

Refresh it only from representative CI or full-gate exports (unittest id → seconds), never from a laptop:

```bash
scripts/e2e update-timing-baseline --from /tmp/ci-e2e-timings.json          # dry run
scripts/e2e update-timing-baseline --from a.json --from b.json --include-exact --write
```

`--write` takes the median across exports and fails closed unless they cover every current module and test ID and `--include-exact` is given. Use `--allow-partial` or another `--output` for experiments.

## Profiling

`--profile` (or `PRKS_E2E_PROFILE=1`) records per-test infrastructure phases:

- `seed_build`, `browser_context`, `async_wait`, `server_stop`;
- `server_start`, partitioned into `server_spawn` and `server_http_ready`;
- `app_ready`, partitioned into `app_navigation`, `app_sidebar_wait`, `app_folder_wait`, `app_route_wait`;
- browser Navigation Timing `nav_*` intervals (a subset of navigation, not extra work).

Nested phases partition their parent: never add them to it. Failed attempts are reported as `*_failed` phases, separately from the successful attempt. `nav_timing_*` entries are counts, not seconds.

```bash
python tests/e2e/run.py --feature sync --jobs 1 --no-pointer-capture --profile
```

Profiled runs never write timing or last-failed history (`policy.benchmark_modes()`), because instrumented durations would poison normal sharding. On GitHub, run **PRKS Full E2E Gate** manually with the `profile` input.

## Diagnostics

- `PRKS_E2E_DIAGNOSTIC=1` prints privacy-safe lifecycle heartbeats (`START`, `SERVER_READY`, `CONTEXT_READY`, `APP_READY`, `BODY_DONE`, `CONTEXT_CLOSED`, `SERVER_STOPPED`).
- The per-test watchdog (`PRKS_E2E_TEST_WATCHDOG`, default 120 s, `0` off) kills a stuck worker and reports the test and stage, well before `PRKS_E2E_FULL_TIMEOUT` (1200 s). It never retries.
- `PRKS_E2E_CHROMIUM_RECYCLE_EVERY` relaunches Chromium lazily after N contexts in heavy service-worker modules (default 1 for Offline Work metadata, `0` off). Contexts stay per-test either way.
- `PRKS_E2E_REDUCED_MOTION=1` opts into `prefers-reduced-motion` for motion experiments; it stays off for the gate because it changes layout that scroll-restore assertions depend on.

## Coverage map (shadow mode)

`.github/workflows/e2e-coverage-map.yml` (weekly and manual) runs the full suite with `PRKS_E2E_COVERAGE_MAP_DIR` set. `tests/e2e/coverage_map.py` then records, per test, the Python lines its server ran (coverage.py) the `frontend/js/**` lines its pages ran (Chromium precise coverage; a line counts when its innermost function ran), and the `frontend-app/src/**` lines behind the parts of the Vue bundle and of the classic scripts built from `frontend-app/src` (such as `frontend/js/editor-recovery.js`) that ran. For the last, the job builds the frontend, then hidden source maps of the bundle and scripts, and refuses a map unless its rebuilt file is byte-identical to the built one. `PRKS_CLASSIC_SOURCE_MAP_DIR` makes `build-classic-script.mjs` write a script and its map there instead of to `frontend/js`. Each shard uploads `e2e-coverage-map-N.json.gz`.

`python -m tests.e2e.coverage_map select MAP... --base B --head H` prints what a map-based selection would run for a diff:

- each changed `backend/**`, `prks_app.py`, `frontend/js/**` or `frontend-app/src/**` line selects the tests that ran it (an insertion selects the tests that ran the lines on either side; a Vue source line that produced no bundle code, such as a prop default, selects through the nearest lines that did);
- a change inside a `.vue` file's `<style>` keeps the full suite, since CSS is not measured;
- lines changed on master since the map was recorded are translated back to the map's commit;
- a `frontend-app/**` declaration file (`.d.ts`) selects nothing, because it emits no JavaScript. Other TypeScript modules count as code, even when they declare only types: a line break inside a comment or a type assertion can make such a module emit code;
- an English message catalogue (`frontend-app/src/i18n/locales/**.json`) that only gains keys selects nothing: a new key reaches a page only through code that names it, and that code is a changed line of its own. A changed or removed message keeps the planner's rule;
- every other file keeps the planner's rule, and one that would run the full suite keeps the whole selection full;
- smoke is always added.

On every pull request, `.github/workflows/e2e-selection-shadow.yml` (advisory, not required) runs `scripts/ci/e2e_selection_shadow.py`: it takes the newest complete map recorded on master and writes both what the map would run and what the gate plan runs to the job summary, and to the `e2e-selection-shadow` artifact (kept 90 days) for later comparison with the gate's failures.

Daily, `.github/workflows/e2e-selection-accuracy.yml` (advisory) runs `scripts/ci/e2e_selection_accuracy.py`: for each pull request head of the last 7 days (gate failure logs keep 7 days), it compares the gate's failed tests with that head's shadow selection. The standing issue **E2E selection accuracy** (label `e2e-selection-report`) keeps one summary comment, edited in place, of the tests the gate planned against the tests the map would have selected (planned counts, not timings). New comments list each gate failure the map would not have run, once, so each miss can be checked as a real regression or a flake. When GitHub refuses an artifact download (for example, the account's artifact egress is over its limit), that head's row says so, the summary counts it, and the next daily run tries it again. A miss that a later run finds for the same gate run gets its own new comment.

A gate run that review-aware CI held back ran no tests. The report counts it on its own line and does not compare it.

What limits the selection (measured in December 2026 on 99 pull request heads against a map of the same week): 41% of the executed `frontend/js` lines, 51% of the executed Python lines and 23% of the executed Vue and TypeScript lines run in at least 95% of the tests. They run when the server imports its modules (route tables, definitions) or when the shell mounts (components that every page mounts). A pull request that changes such a line selects nearly every test: of the 33 heads with a subset selection, 27 selected 931 of 949 tests and the other 6 selected 669. A newer map does not change this. A narrower selection would need the recorder to tell load-time lines from the lines a test's own actions run, and a rule for a changed load-time line.

The gate does not read the map. It is evidence for deciding whether it should. Not measured: vendored scripts, CSS and HTML, service and web workers, and app-side reloads no test call started.

## Packaged distribution gate

`.github/workflows/e2e-classic-distribution-gate.yml` (not required) re-runs browser tests on the bundled production frontend. Its `packaged-plan` job (`tests/e2e/run.py --packaged-plan`, rules in `plan_packaged_e2e` in `tests/e2e/policy.py`) picks the set:

- a pull request that changes a `PACKAGED_FULL_PATHS` file (packaging scripts, `Dockerfile`, `frontend/sw.source.js`, the shell page, the manifest, the frontend build recipe (`scripts/build_frontend.py`, `scripts/dependency_gate.py`, `frontend-app/scripts/**`, `vite.config.*`, `tsconfig*.json`, `frontend-app/package.json` and `package-lock.json`, because a runtime package can also be a build tool's dependency), the npm vendor islands under `tools/`, the gate itself, `tests/e2e/run.py` or `tests/e2e/policy.py`) runs every test on `PACKAGED_FULL_SHARDS` shards. Git holds no build outputs, so no output diff decides the plan;
- any other pull request that matches the gate's `paths` filter runs only the `packaged-smoke` job (the 9 curated smoke tests plus 5 packaged PDF, offline and Graph boundaries). The required Full E2E gate already runs every test on the source tree, and an audit of three weeks of runs (November 2026) found no packaged-only failure outside the Docker build, which still runs on every such pull request with the service worker upgrade/rollback job;
- manual `full` and `compare` runs, including the nightly master CI (`master-ci.yml`, which dispatches `full`), run every test, so the rest of the suite still runs on the packaged frontend once per night after merges. Manual `smoke` runs only the smoke job; manual `compare` runs both.

## Shards and runners

A pull request MUST get its full result in about four minutes. The browser suite sets that time, so both E2E gates split it into `FULL_GATE_EXTERNAL_SHARDS` shards (`tests/e2e/policy.py`, currently 20).

- **Width.** Setup costs each shard about 30 s, so a wider matrix spends more runner time. GitHub runs a limited number of an account's jobs at one time; the rest wait. A width that fills that limit makes the gate slower.
- **Order.** The shards wait for the plan and the frontend build only. They do not wait for the Test Gate: its result comes at about the same time as theirs.
- **Setup.** PostgreSQL starts in the background (`wait: "false"` of `.github/actions/postgres`) while the job installs its packages. `.github/actions/postgres/ready` then waits for it and shows its log.
- **Architecture.** Pull requests run the browser, unit, PostgreSQL and Vitest jobs on `ubuntu-24.04-arm`. Master CI runs the same jobs on x64 every night.

Measured in December 2026 on one commit, the test step of one of 8 shards at 3 workers:

| Runner CPU | Test step |
| --- | ---: |
| Arm Neoverse V3 | 186-206 s |
| Intel Xeon 6975P | 289 s |
| Arm Neoverse N2 | 294-332 s |
| AMD EPYC 9V45 | 317 s |
| AMD EPYC 7763 | 390 s |

A gate waits for its slowest shard. The slowest Arm CPU is faster than the slowest x64 CPU.

## Local workers per CI shard

Each shard of both E2E gates runs `FULL_GATE_SHARD_JOBS` local workers (`tests/e2e/policy.py`, currently 3). The planner writes it into each matrix row as `jobs`. On Arm Neoverse N2, 4 workers gave no material gain (283-327 s against 294-332 s).

Measured in December 2026 on one commit, with the full suite (936 tests) on 8 shards of `ubuntu-latest`:

| Workers per shard | Slowest shard job | Summed shard jobs | Result |
| --- | ---: | ---: | --- |
| 1 | 610 s | 73.2 min | pass |
| 2 | 398 s | 47.5 min | pass |
| 3 | 386 s | 42.7 min | pass |
| 4 | 382 s | not counted | 4 failures in 3 shards |

What the runner gives and what limits it:

- A hosted runner has 4 vCPUs, 16 GB of memory, no swap and no CPU steal. The CPU model changes from job to job (AMD EPYC 7763, 9V74, 9V45; Intel Xeon 8370C, 6973P, 6975P). On an EPYC 7763 or a Xeon 8370C, a shard takes about 25% longer. The slowest shard of a gate is usually the one that got the slowest CPU.
- CPU is the limit. At 3 workers the runner is 85-90% busy (CPU pressure 50-58%); at 4 it is 96-100% busy (pressure 67-72%). At 4, timing-sensitive tests fail, so 4 is not used.
- Chromium uses about 40% of the CPU time, PRKS servers 17%, the Playwright driver and other processes 14%, the test processes 5%, PostgreSQL 3%. The rest is kernel time.
- Memory is not a limit: the peak is below 4.5 GB at 4 workers. Disk I/O and PostgreSQL are not limits: at most 24 connections of 100, no lock waits and no deadlocks.
- Fixed job cost is about 40 s (containers, checkout, Python, packages, Chromium cache). Workers inside one shard finish within 15 s of each other.

With 8 shards, a shard job took 4.0-5.5 min on a fast x64 CPU and 6.0-6.5 min on a slow one.

To measure again, run **PRKS Full E2E Gate** manually:

- `local_jobs`: workers per shard (`policy` keeps `FULL_GATE_SHARD_JOBS`).
- `shards`: a comma-separated subset, for example `4,7`. A subset run always fails the `Full E2E gate` job, so it can never count as a gate result.
- `resource_metrics`: samples CPU, CPU pressure, memory, disk, processes, CPU seconds per process kind and PostgreSQL connections and locks every 2 s (`scripts/ci/e2e_resource_sampler.py`). The job summary shows the table, and the `e2e-resources-*` artifact holds the samples.

Runs with different `local_jobs` run at the same time. Compare first attempts only, and read the CPU model in the job summary before you compare two shards. The packaged gate has the same `local_jobs` input.

## Moving coverage out of the browser

Decide by coverage, never by duration. Classify each contract as KEEP, SPLIT or MOVE (`tests/e2e/AGENTS.md`). Land the faster replacement before removing the browser scenario, and never delete an E2E only because a similarly named unit test exists.

Families already rationalized, with the browser boundary each keeps (contract-by-contract maps: `docs/e2e-coverage-maps.md`):

| Family | Kept in Chromium | Moved to |
| --- | --- | --- |
| Work Tags | offline/reload/reconnect, conflict UI, degraded catalog, cache clear, queue wiring, Tag lifecycle; one remount coalescing check | `run_local_store_selftest.js`, `run_work_tag_sync_selftest.js`, `test_frontend_work_tag_sync.py`, `tests/pg/test_works_sync.py` |
| Work source | 14 scenarios incl. editor `state.observed`, Apply, convergent ACK | `run_work_source_sync_selftest.js`, `test_work_source_rules.py` |
| Work opens | offline open and reconnect UI | `run_work_open_sync_selftest.js`, `test_work_open_rules.py` |
| Work notes, metadata, people | editor, reload and conflict UI | `run_work_note_sync_selftest.js`, `test_work_metadata_rules.py`, `run_work_role_domain_coherence_selftest.js` |
| Concepts, Positions, Arguments, Playlists, Folders | route, cache-visible projection and navigation guards | `run_argument_ack_coherence_selftest.js`, `run_offline_read_model_shape_selftest.js`, `run_playlist_sync_selftest.js`, HTTP tests in `tests/pg/` |

## Still worth measuring

Change these only when profiling shows a material gain and the behavior stays covered:

1. Smaller composable seeds, if seed work is significant (risk: vacuous assertions).
2. A real application-ready signal to replace stacked readiness waits. Never an E2E-only endpoint or fake backend.
3. Faster legitimate server startup, never skipping production startup paths in tests.
4. Fewer reloads and duplicate heavy views (PDF, graph, editors) inside one scenario.

Not to do without a proven equivalent reset: server reuse across tests or browser-context reuse. Never remove failure collection, add retries, or shorten Playwright timeouts for speed. Measured settle delays (for example `_wait_entity_cached`) stay.

## Benchmark protocol

1. Same commit apart from the candidate, same machine and Chromium.
2. `--jobs 1` for per-test changes; same feature or test IDs.
3. At least two warm runs; report median per-test timings, not only suite wall time.
4. Check failures and flakiness as well as speed.
5. Then run the parallel feature gate and the full gate once, and put the measured change in the PR description.
