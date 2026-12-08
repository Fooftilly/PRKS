# Performance monitoring

PRKS watches two kinds of performance:

- **CI performance**: how long the gate workflows take and how many runner-minutes they use. The weekly CI report reads it from runs that already happened. It runs no test again.
- **Application performance**: how fast PRKS answers on synthetic libraries of known size. A benchmark suite on disposable PostgreSQL databases measures it. That suite is planned in a separate pull request; until it merges, the CI report covers CI performance only.

All findings are advisory. No check is required and no threshold blocks a pull request. A blocking check needs the maintainer's approval and evidence that the check is reliable.

## Shared rules

`scripts/ci/perf_signal.py` judges every metric the same way.

- A metric is a set of samples. The report uses the median and the median absolute deviation (MAD). It never compares single runs.
- The report compares the current median with an **accepted reference**, not with last week. A slow creep cannot become the new normal.
- The noise band is `max(15 %, 3 × 1.4826 × MAD / median)` of the reference. A change inside the band is noise.
- A **control metric**, measured in the same runs, tells a slow runner from slow code. In CI the control is the setup and install time of the same jobs. In the benchmarks it is a fixed CPU and SQL calibration loop. When the control rose as much as the metric, the verdict is `infrastructure`, not `regressed`.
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

Records are written on master runs only (`GITHUB_REF` is `refs/heads/master` and the event is not `pull_request`), so pull request and branch checks stay clean. An E2E run in a benchmark mode writes its record with a `config` list, which keeps the run out of comparisons. A record also names its test processes per job (`workers`) when there are more than one. They are part of the suite's name (`e2e-w3`), because contention changes every test's time: a suite run with three workers never compares with one run serially. Each run must prove its test processes per job. The E2E and packaged gates prove them in the default-options step's name, so an E2E run whose records were not read still gives workflow metrics, but no suite metric. Another test workflow proves them only with its records (each suite and its workers). A workflow without test jobs proves none are needed. A master Test Gate run measures coverage, so its tests run instrumented: a run whose coverage set-up failed uploaded no coverage and is left out. A run that proves nothing has an unknown configuration and is left out of every metric of its workflow, wall and runner time included. The reference records each workflow's widths and workers. A workflow it has no workers for is not judged at all until a new reference: an input at its default names a policy, not the worker count that policy had when the reference was measured. The report reads records from the check-run annotations of the newest 5 master full runs of the E2E and packaged gates that match the reference's widths and workers, and of every master full run with the reference widths of other workflows, at most 60 reads per workflow. A reference candidate reads every configuration first and chooses after. Records need no artifact download and no log download. A test job without a record is listed as missing. A run whose records are not all read gives no suite measurement: a suite is never judged on some of its shards. Each suite's control is the setup and install time of the runs that gave records.

### Reference baseline

The accepted reference is `scripts/ci/ci_perf_reference.json`. It records the window, the runs, the commit SHAs, the configuration, each workflow's shard widths and test processes per job (`workers`) and, per metric, `n`, median, MAD and (from 10 samples) p90. The builder takes each workflow's most common widths and workers among the runs that prove them; a tie leaves the workflow out, so a reference never mixes the runs before and after a worker change. Check the widths and workers before you accept a candidate. The shipped reference predates proven workers, so it judges only the workflows without test jobs until its refresh.

Build a candidate:

```bash
GITHUB_TOKEN=... GITHUB_REPOSITORY=Fooftilly/PRKS \
  python scripts/ci/ci_timing.py reference --since 2026-12-08 --note "after #1721 and #1723" \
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
5. Confirm with a same-runner A/B before a fix: alternate baseline and candidate samples on one machine. Separate CI dispatches land on different hosted runners, so dispatches in alternation do not control runner variation; treat them as more evidence, not as an A/B. For the application, use the benchmark A/B mode once the benchmark suite has merged.
6. Record the result on the owning issue (#740 for E2E cost, #765 for application performance, #651 for CI policy).

## Maintenance

- A new gate workflow goes in `scheduled_report.CI_WORKFLOWS`. Its test jobs go in `ci_timing.TEST_JOBS` and write a timing record.
- A new step must keep its phase. Check `ci_timing.phase_of` when a step name starts a new pattern.
- `tests/test_ci_timing.py` and `tests/test_perf_signal.py` plant regressions, slow runners, missing weeks and repeated reports. Keep them passing.
