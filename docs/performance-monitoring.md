# Performance monitoring

PRKS watches two kinds of performance:

- **CI performance**: how long the gate workflows take and how many runner-minutes they use. The weekly CI report reads it from runs that already happened. It runs no test again.
- **Application performance**: how fast PRKS answers on synthetic libraries of known size. A benchmark suite on disposable PostgreSQL databases measures it (`scripts/perf/`). The weekly CI report judges it in an "Application benchmarks" block.

All findings are advisory. No check is required and no threshold blocks a pull request. A blocking check needs the maintainer's approval and evidence that the check is reliable.

## Shared rules

`scripts/ci/perf_signal.py` judges every metric the same way.

- A metric is a set of samples. The report uses the median and the median absolute deviation (MAD). It never compares single runs.
- The report compares the current median with an **accepted reference**, not with last week. A slow creep cannot become the new normal.
- The noise band is `max(15 %, 3 × 1.4826 × MAD / median)` of the reference. A change inside the band is noise.
- A **control metric**, measured in the same runs, tells a slow runner from slow code. In CI the control is the setup and install time of the same jobs. In the benchmarks it is a fixed CPU and SQL calibration loop, and it applies to times only: a slower runner never excuses more SQL statements or more memory. When the control rose as much as the metric, the verdict is `infrastructure`, not `regressed`.
- When the reference has at least 10 samples, the 90th percentile gets its own verdict, as metric `<metric>:p90`. A slower tail is `regressed` even when the median improved. A current side with fewer than 10 samples gives the tail no verdict, so a short week cannot resolve a tail finding.
- Four reports in a row that never improve and rise 10 % or more in total are `drifting`. Only a week with enough samples on a normal runner is a point; any other week is a gap, and a gap breaks the run.
- A missing, short (fewer than 3 samples on either side, the reference included), failed or reference-less measurement is `missing`, `insufficient` or `no-baseline`. It is never a pass. The report lists these metrics under "No verdict this week".

### Finding lifecycle

| Stage | When | Notification |
| --- | --- | --- |
| suspected | First report with `regressed` or `drifting` | None |
| confirmed | Second report in a row | One new issue comment |
| persistent | Third and later reports | None |
| unverified | A suspected or confirmed metric was not measured, or the runner was slow | None; the count is kept |
| resolved | A measured report inside the band | None |

The CI timing section judges the last whole ISO week (master runs created Monday to Sunday, UTC), whatever day the report runs. Two reports never judge the same runs as two different weeks. The state block records that week and the metrics it already notified. A second report for the same week (a manual dispatch) starts from the state before that week. It advances no finding again and never notifies a metric the week already notified. A metric that the second report cannot measure keeps the week's last count, so a confirmed finding is not rewound. When the report comment would pass its size limit, each metric keeps only the last three points that drift detection reads. Counts and the notified metrics stay. A week with no published report (a failed report job) is a gap in each metric's history, also across a year boundary, so two weeks apart never read as adjacent points of a creep.

A same-runner A/B (`perf_signal.same_runner_ab`) can also confirm a regression. It alternates baseline and candidate runs on one machine. It needs a ratio outside the band and more than half of the candidate samples above the baseline median.

## CI performance

The Monday CI report (`scripts/ci/scheduled_report.py ci`, issue "CI cost and failure report", label `ci-report`) has a "CI timing" section. `scripts/ci/ci_timing.py` builds it from data the report already reads.

### What it shows

- **Execution kind** of each sampled run: `full`, `affected`, `smoke`, `docs-only`, `deferred`, `cancelled`, `failed`, `incomplete`, `skipped`, `nightly-unit`, `other`. The median wall time and runner-minutes of `full` runs. Runs with re-runs.
- **Phases** of master full runs: queue (job created to started), setup, install, work, teardown. Step names decide the phase (`ci_timing.phase_of`).
- **Shard imbalance**: the slowest matrix shard over the median shard, per matrix family.
- **Suites**: test counts, seconds, milliseconds per test, slowest modules and tests.
- **Largest runner-minute contributors**, per workflow and phase.
- **Review-aware CI**: deferred attempts, avoided runs, estimated savings, gate overhead and resume wait, from `review_gate.summarize_attempts` over the pull request runs the report read.
- **Packaged E2E**: smoke, full and docs-only pull request runs, and master full packaged runs that failed (possible smoke escapes).
- **Master (nightly) validation cost**, coverage included.
- **Findings**, **missing measurements** and **recommendations**.

### Equivalent configurations only

Only master runs that ran the full gate in one attempt and passed are compared with the reference. A re-run of failed jobs measures only those jobs, so it is left out. A workflow with test options on manual dispatch needs positive evidence of the defaults: each test job ran a step that runs only with every option at its default, `local_jobs` included (`ci_timing.DEFAULT_OPTIONS_STEPS`). The step's name also states the job's test processes (`3 workers per shard`). A run without that evidence, or whose timing records name non-default options, is left out. So is a packaged `compare` dispatch, which runs the smoke set beside the full shards. The reference records each workflow's shard widths. A run with other widths is left out, however many such runs the week has; a workflow without recorded widths is not judged. Pull request runs run a plan (docs-only, affected, smoke). They are counted by kind but never judged. The scheduled nightly unit repetition is its own kind.

Test counts grow with the code. The report judges milliseconds per test, not suite seconds, so new tests are not a regression.

### Timing records

Each test job writes one notice annotation, titled `PRKS timing record`, at its end (`scripts/ci/timing_record.py`). It holds the test count, seconds and the 10 slowest modules and tests. Writers:

- `scripts/ci/unit_workers.py` (suite `unit`);
- `tests/e2e/run.py` (suite `e2e`, also in the packaged gate);
- `scripts/ci/pg_workers.py` (CI shards) and `scripts/ci/timed_unittest.py` (other `scripts/test-postgres` runs), suite `pg`.

Records are written on master runs only (`GITHUB_REF` is `refs/heads/master` and the event is not `pull_request`), so pull request and branch checks stay clean. Tests never write records: the unit runner sets `PRKS_TIMING_RECORDS=off` while tests run, because a test that drives a runner would otherwise write a record into its own job. An E2E run in a benchmark mode writes its record with a `config` list, which keeps the run out of comparisons. A record also names its test processes per job (`workers`) when there are more than one. They are part of the suite's name (`e2e-w3`), because contention changes every test's time: a suite run with three workers never compares with one run serially. Each run must prove its test processes per job. The E2E and packaged gates prove them in the default-options step's name, so an E2E run whose records were not read still gives workflow metrics, but no suite metric. Another test workflow proves them only with its records (each suite and its workers). A workflow without test jobs proves none are needed. A master Test Gate run measures coverage, so its tests run instrumented: a run whose coverage set-up failed uploaded no coverage and is left out. A run that proves nothing has an unknown configuration and is left out of every metric of its workflow, wall and runner time included. The reference records each workflow's widths and workers. A workflow it has no workers for is not judged at all until a new reference: an input at its default names a policy, not the worker count that policy had when the reference was measured. The report reads records from the check-run annotations of the newest 5 master full runs of the E2E and packaged gates that match the reference's widths and workers, and of every master full run with the reference widths of other workflows, at most 60 reads per workflow. A reference candidate reads every configuration first and chooses after. Records need no artifact download and no log download. A test job without a record is listed as missing. A run whose records are not all read gives no suite measurement: a suite is never judged on some of its shards. Each suite's control is the setup and install time of the runs that gave records.

### Reference baseline

The accepted reference is `scripts/ci/ci_perf_reference.json`. It records the window, the runs, the commit SHAs, the configuration, each workflow's shard widths and test processes per job (`workers`) and, per metric, `n`, median, MAD and (from 10 samples) p90. The builder takes each workflow's most common widths and workers among the runs that prove them; a tie leaves the workflow out, so a reference never mixes the runs before and after a worker change. Check the widths and workers before you accept a candidate. A workflow enters the reference only with at least 3 comparable runs. Shard widths and workers do not show a new job or step, so give each changed workflow a `--cohort WORKFLOW=TIME` with the creation time of its first run after the change; earlier runs of that workflow are left out. Keep every cohort of the accepted reference (its `cohorts` field) unless a later change replaces it: a workflow without a cohort takes every run of the window. The weekly report reads the same cohorts and never judges a run created before its workflow's cohort; such a run still counts in the week's cost totals. The reference of 2026-12-10 judges only the E2E gate and deployment validation: the other workflows changed with #1759 and had fewer than 3 runs after it, and Test Gate had no proven workers (the unit tests wrote stray records into the unit job).

Build a candidate:

```bash
GITHUB_TOKEN=... GITHUB_REPOSITORY=Fooftilly/PRKS \
  python scripts/ci/ci_timing.py reference --since 2026-12-08 \
    --cohort e2e-gate.yml=2026-12-09T16:36:38Z \
    --cohort e2e-classic-distribution-gate.yml=2026-12-09T16:36:38Z \
    --cohort static-analysis.yml=2026-12-09T16:36:38Z \
    --cohort sonarcloud.yml=2026-12-09T16:36:38Z \
    --cohort test-gate.yml=2026-12-09T16:36:38Z --note "after #1759" \
  > scripts/ci/ci_perf_reference.json
```

Accept a new reference in a pull request, only when:

- a change to what master runs do has merged (new jobs, new coverage, new shards), and
- at least 3 master full runs of each changed workflow ran after it.

Never accept a reference to hide a regression. The pull request names the change that justifies it. Rolling weekly medians (12 weeks) stay in the report's hidden state block, beside the fixed reference. The state block also stores a digest of each workflow's part of the reference. When that part changes, the workflow's history and finding counts start over, and the report says so: an earlier finding there is unverified, never confirmed or resolved by a comparison with the new reference. Other workflows keep their history. A missing or unreadable reference file replaces nothing: the report gives no verdicts that week, keeps every finding count and digest, and adds a gap to each history.

### Budget

The report job has a 20-minute limit. The timing section adds at most 60 annotation reads per workflow. It reuses the job lists the report already reads. It downloads no artifact.

## Investigating a regression

1. Open the CI report. Read the finding row: metric, current and reference medians, change, band.
2. Check "Missing or unreliable measurements". An `unverified` finding has no new evidence.
3. Compare the phases. A rise in `work` with flat `setup` and `install` points at the code or the tests.
4. Find the first slow run in the rolling history. List the commits merged between it and the last fast run.
5. Confirm with a same-runner A/B before a fix: alternate baseline and candidate samples on one machine. Separate CI dispatches land on different hosted runners, so dispatches in alternation do not control runner variation; treat them as more evidence, not as an A/B. For the application, use the benchmark A/B mode (below).
6. Record the result on the owning issue (#740 for E2E cost, #765 for application performance, #651 for CI policy).

## Application performance

`scripts/perf/run.py` starts a PRKS server on a disposable PostgreSQL database, seeds a synthetic library through the HTTP API, and measures it. It never reads `data/`, a live `PRKS_STORAGE` or a real library.

### Tiers

| Tier | Works |
| --- | ---: |
| small | 150 |
| medium | 1,000 |
| large | 10,000 |

`scripts/perf/library.py` generates every title, author, DOI, tag, folder, concept, person, note and project. A tier always builds the same shape. The Works come from the B5 seed (`scripts/b5_browser_baselines.py`) plus generated BibTeX imported in chunks of 500.

### What it measures

- **Start**: first start, and three restarts to a ready server.
- **API**: catalogue, browse, folder detail and tree, tags, recent, search (keyword, author, any field), Work detail, Research Graph, projects and project detail. Per call: wall time, SQL statement count and SQL execution time (`pg_stat_statements` on the disposable cluster, reset around each call). Only statements of the runtime role count, the role the server connects as; a scenario with 0 counted statements fails.
- **PDF**: page labels, annotations, content and a byte range of a seeded PDF.
- **Notes autosave**, and the **offline queue**: ten queued sync operations sent in one drain.
- **Jobs**: three imports of one fixed 500-entry batch, each until its jobs settle, and the seed backlog. The imports run last, so the Works they add change no other metric; each run of a tier adds the same Works in the same order.
- **Backup and restore**: backup, download, archive size, restore staging, restore, and the job backlog after a restore.
- **Memory**: server RSS at start and after the API scenarios, growth over 600 repeated requests, and peak.
- **Browser** (optional, on by default): the B5 browser scenarios and JavaScript heap growth, in every tier the run measures. Each scenario starts from the Tags page with one tab. One that fails is listed by its name, the page is opened again, and the other scenarios keep their numbers; only the heap growth needs all of them. The `browser` option is part of the workload, so a run without it is never judged against a baseline measured with it.
- **Calibration**: a fixed CPU loop and a fixed SQL `generate_series` query. They are the control: when they slowed as much as a metric, the verdict is `infrastructure`.

After the seed jobs settle, the runner runs `ANALYZE`, so query plans do not depend on whether autovacuum reached the new tables first. Without it, the small tier's search took 80 ms (70 ms in SQL); with it, 12 ms (1.7 ms in SQL). Each scenario runs once to warm up and then `--repetitions` times (default 7). The result is a median, a MAD and the samples. A failed scenario is listed under failures; the result is then incomplete, and every metric it lacks is `missing`.

### Running

```bash
scripts/test-postgres --bench run --tiers small,medium --output /tmp/bench.json --summary /tmp/bench.md
python -m scripts.perf.run compare /tmp/bench.json
```

`--bench` starts a disposable PostgreSQL 18 server and refuses `PRKS_TEST_DATABASE_URL`. Before it provisions a library, each tier checks the cluster name nonce over a read-only maintenance connection, as `scripts/pg_stat_profile.py` does. An unproven server is refused before any write. A failed check, or a failed maintenance connection, makes that tier incomplete; the result keeps the other tiers.

### Baselines

Each tier's accepted baseline is `scripts/perf/baselines/<tier>.json`. It records the last run's commit, runner, Python and dependency hashes, the commits of all runs, the configuration, the fixture shape and, per metric, `n`, median, MAD and (from 10 samples) p90. Accept complete results of at least 3 CI runs in a pull request, oldest first:

```bash
python -m scripts.perf.run accept run1.json run2.json run3.json --note "why the old baseline no longer holds"
```

`accept` pools each metric's samples across the runs. One run's samples show only the noise inside that run. Two consecutive CI runs of the small tier differed by 17 to 33% on 5 of 80 metrics, which one run's band called regressions. The pooled MAD holds that run-to-run spread. A one-off metric (one sample per run) keeps the last run's value and stays context.

Hosted runners are not one machine. The first seven runs met four CPU models (AMD EPYC 9V74, 9V45 and 7763, Intel Xeon 8573C), with the calibration CPU loop between 42 and 82 ms; one 9V74 runner took 60 ms and another 74 ms. On a slower runner the calibration control turns a slower metric into `infrastructure`; on a faster one, metrics read `improved`. A held-out 7763 run against a baseline from two 9V74 runs gave no `regressed` verdict. Accept runs of one runner class when you can. 

`accept` refuses an incomplete result, results of different configurations, results whose tier has different fixture shapes, and results measured with another protocol than the current one (each result stores its protocol). A baseline and each benchmark record carry a workload digest: the fixture shape, the configuration and the measurement protocol (`results.PROTOCOL`, raised when a scenario changes what it measures). A tier measured with another workload than its baseline is not judged: its findings stay unverified until a matching baseline is accepted. The run summary names such tiers as unverified. The `note` of a baseline says what it holds that is not good. The search numbers of the present ones are from before #2829 and too slow, so accept new ones after it merges. The rules for accepting a CI reference apply here too: never accept a baseline to hide a regression. A tier without a baseline gives `no-baseline` verdicts. A replaced baseline starts that tier's history and findings over; other tiers keep theirs. A missing baseline file replaces nothing: its tier keeps its findings, unverified, and its history gets a gap.

### Schedule and records

Master CI starts `performance-benchmarks.yml` with the other weekly scans on Monday night: small and medium, plus large in the first week of a month. A pull request runs the small tier when it changes the benchmark code or a page or script that the browser scenarios open. `SCENARIO_SOURCES` in `scripts/b5_browser_baselines.py` names the files of each scenario. `tests/test_perf_bench.py` fails when a scenario has no entry there, when a named file does not exist, or when the paths of the workflow are not the same files. It cannot find a file that is missing from both lists: add the files that a new or changed scenario opens. The job is advisory: its steps cannot fail a pull request, and it is not a required check.

On master the job writes one notice annotation per tier, titled `PRKS benchmark record`: tier, commit, completeness, the names of the scenarios that failed, and per metric `n`, median, MAD and (from 10 samples) p90. The weekly CI report takes each tier's newest measurement of the baseline's workload among the judged week's master runs, so a later dispatch of one tier keeps the other tiers of the weekly run, and a later dispatch with other options does not hide the weekly measurement. It takes a measurement of another workload only when no run matches, and names the run of each tier. It judges each metric against the baseline, with the shared rules and lifecycle (metric names `app:<tier>:<metric>`). The full result is a 30-day artifact.

The report names each failed scenario. It also counts, per tier, the weeks in a row in which the tier was not fully judged: no record, an incomplete record, no accepted baseline, or another workload than the baseline. After two such weeks it posts one new comment with the reason. The next comment for that tier comes only after a week that was judged. Small and medium count every week, and a week without a published report ends their row. Large counts only in a week with a record of it. A second report of a week that finds no record of a tier keeps the count of the first.

### Same-runner A/B

Dispatch the workflow with `baseline_ref` set to a commit, a tag or a branch name such as `master`. The job checks out both commits and alternates baseline and candidate runs of one tier on the same runner (`run.py ab`). With `browser` (the default) both sides also run the browser scenarios. Both sides run in one Python environment, so the tool refuses two commits that pin different dependencies. It also refuses rounds that measured different workloads. It compares each metric with `perf_signal.same_runner_ab`. Its rounds write no benchmark record, and the weekly report never takes an A/B run as the week's measurement. This controls runner variation, which separate dispatches cannot. It does not control noise inside one machine; repeat with more rounds when a verdict is close to the band.

### Budget

The job has a 90-minute limit. Small and medium take about 5 minutes together on a local machine; large takes longer and runs once a month.

## Maintenance

- A new gate workflow goes in `scheduled_report.CI_WORKFLOWS`. Its test jobs go in `ci_timing.TEST_JOBS` and write a timing record.
- A new step must keep its phase. Check `ci_timing.phase_of` when a step name starts a new pattern.
- A new benchmark scenario goes in `scripts/perf/run.py`. Accept new baselines once it ran on master.
- `tests/test_ci_timing.py`, `tests/test_perf_signal.py` and `tests/test_perf_bench.py` plant regressions, slow runners, missing weeks and repeated reports. Keep them passing.
