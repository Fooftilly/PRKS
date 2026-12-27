# Review-aware CI

A pull request with an unresolved review thread cannot merge: the master ruleset requires thread resolution. A fix for the thread usually comes as a new push, which runs every gate again. Review-aware CI holds the expensive pull request tests while a thread is open, and runs them again once every thread is resolved.

The policy is [`scripts/ci/review_gate.py`](../scripts/ci/review_gate.py). Its tests are `tests/test_review_aware_ci.py`.

## What waits and what runs

While a thread is open, these jobs wait:

| Workflow | Jobs that wait | Required check that fails while they wait |
| --- | --- | --- |
| PRKS Test Gate | Unit / API / contract tests, PostgreSQL helper shards | `Unit / API / contract tests`, `PostgreSQL helper tests` |
| PRKS Full E2E Gate | E2E shards, E2E pointer capture | `Full E2E gate` (without the label `full-e2e`, the push set job fails and `Full E2E gate` stays missing) |
| Deployment validation | Docker runtime smoke, PostgreSQL Compose acceptance | `Deployment validation gate` (missing while a change in scope waits for the label `full-e2e`) |
| E2E Classic Production Distribution Gate | Docker build modes, service worker upgrade and rollback, packaged plan, shards and smoke | none (the workflow is advisory: its jobs show as skipped and its run fails at **Review-aware CI**) |

These always run: Ruff, Pyright, ESLint, the Vue checks, workflow lint, CodeQL (for the languages the change can affect), zizmor, SonarCloud, dependency review and Mergify Merge Protections. The cheap plan jobs (docs-only scope, E2E plan, deployment scope) also run.

This rule is separate from the docs-only skip and from the affected-test selection. Each decides on its own, and a deferral never changes their result.

## Decision

Each gated workflow has the same first job, **Review-aware CI**. It runs only for `pull_request` events to `master` (the resume handles no other base) and only when the repository variable `PRKS_REVIEW_AWARE_CI` is `observe` or `enforce`. It reads the policy from the pull request's base commit, so a pull request cannot change how its own tests are held. Its token can only read.

| Case | Result |
| --- | --- |
| Variable unset, `off` or unknown | The job is skipped. Tests run. |
| Event other than `pull_request` | Tests run. |
| A person started this re-run (attempt 2 or later, actor not a bot) | Tests run. This is the maintainer override. |
| Thread lookup fails, or its answer is incomplete | Tests run, with a warning. |
| No unresolved thread | Tests run. |
| Unresolved threads, `observe` | Tests run. The step "Record observed deferral" records what would wait. |
| Unresolved threads, `enforce` | Tests wait. "Defer expensive tests" fails. |

The lookup reads GraphQL `PullRequest.reviewThreads` with `isResolved` and `isOutdated`, page by page. An outdated thread that is not resolved counts as open. The answer is refused when it holds errors, misses a field, ends a page without a cursor, or counts other than its `totalCount`. Comment counts, approvals and labels are not read.

## Merge protection

A deferral can only make checks fail. It can never make a pull request mergeable.

- A required job is never skipped for a deferral. GitHub counts a skipped required job as passed. Each required job depends on the gate with `if: !cancelled()`, and fails at its first step, "Defer expensive tests", while the tests wait.
- A run that waits for the label `full-e2e` never reports a job with the required name `Full E2E gate` or `Deployment validation gate`. The missing check blocks the merge.
- Only non-required jobs are skipped for a deferral. Their required aggregator fails.
- A cancelled run stays cancelled. On 2026-12-07, the aggregators of cancelled runs (for example run 47722104003) ended as `cancelled`, not `skipped`, so a cancelled run cannot pass a required check either.
- A lookup error or a missing answer runs the tests. A failed or skipped gate job gives no `defer` output, and every job reads only `defer == 'true'` as a reason to wait.
- Nothing publishes a successful check. Nothing resolves a thread, approves, merges or queues. The scripts only read, and the only write is a re-run of failed jobs.

The ruleset needs no change. Do not make **Review-aware CI** a required check: it fails while tests wait, and the required aggregators already carry that failure.

## Resume

[`review-aware-ci-resume.yml`](../.github/workflows/review-aware-ci-resume.yml) runs default-branch code with `actions: write`, `contents: read` and `pull-requests: read`. It never checks out pull request code. GitHub has no workflow event for a resolved thread, so it checks one pull request when:

- a reply is posted in a review thread ([`review-thread-signal.yml`](../.github/workflows/review-thread-signal.yml), which holds no token scope). A reply usually comes just before the resolve, so this check keeps reading the threads for up to 2 minutes;
- a review is submitted ("Review event signal");
- a gated run of the pull request fails, which covers a thread resolved while the deferred run was still finishing.

It also checks every open pull request on a 15-minute schedule, and by hand (one pull request or all, with an optional dry run). The schedule is a backstop only: from 2026-12-04 to 2026-12-07 GitHub started the two hourly schedules of this repository 8 times each instead of 72. A thread resolved without a reply or review waits for the next event on the pull request, the late schedule or a manual run.

The schedule first lists the failed pull request runs of the last 30 days in one request, and reads only the open pull requests whose current head has one. When that list is incomplete, it reads every open pull request. For each pull request, one run list of its current head gives the newest run of each gated workflow. In `enforce` mode, a check with a failed gated run reads the threads before any gated job list. When a thread is open and the check has no wait (the schedule, a failed gated run), the run is `waiting` (deferral not checked) and its gated jobs are not read. With a wait (a thread reply), it reads the gated job lists, and keeps reading the threads while one is open only when the lists confirm a deferral. With no open thread, every check reads the gated job lists. A Dependency Review job stopped by the quota is checked apart from the threads. It re-runs the failed jobs of a run only when all of these hold:

- the run belongs to this repository, a gated workflow, the `pull_request` event, this pull request and its current head;
- the run completed with `failure`, the gate job failed only at "Defer expensive tests", and every other failed job failed only at that step, so a real failure is never retried;
- the run has had fewer than 6 attempts and started less than 29 days ago (GitHub allows 50 attempts and 30 days);
- in `enforce` mode, the live lookup finds no unresolved thread;
- just before the re-run, the run and the pull request are read again: same attempt, still completed and failed, same head, still open.

A re-run of failed jobs also re-runs the jobs that depend on the gate, and the gate decides again from the live threads. A thread that opens again holds the tests again. Just before the re-run, the resume reads the newest run again: a run that another actor (a person, or Mergify's retry) re-ran, or a newer run of the same head, is left alone in that cycle. A re-run that defers again is resumed like any other deferred run. A lookup error re-runs nothing in that cycle. Re-runs of every gated workflow have their own concurrency group, so they never cancel a newer head.

The summary of each resume run lists each pull request, workflow, run and action: `resumed`, `would-resume`, `waiting`, `stuck`, `skipped`, `deferred` or `error`. It writes no comment. The resume run fails when an action is `error`, after it has tried every other run. When the API quota is spent past the run's wait budget, the resume stops at once: the pull requests it did not check are `deferred`, and the run fails with the reset time. The next run checks them.

While `PRKS_REVIEW_AWARE_CI` is `observe` or `enforce`, the same run also re-runs a Dependency Review job that the API quota stopped (see [GitHub API usage](github-api-usage.md)). That re-run waits for no thread. With the switch off, a person re-runs the job.

### Override

To run held tests now, re-run the deferred run yourself: "Re-run failed jobs" on the run page, or `gh run rerun <run-id> --failed`. A re-run that a person starts runs the tests whatever the thread state. It changes no protection: the required checks still need the tests to pass, and merge still needs every thread resolved.

### Recovery

A run marked `stuck` has reached the attempt or age limit, or has a real failure beside the deferral. Push a commit or merge `master` to start new runs, or re-run it yourself.

## Cancellation

Review-aware CI does not cancel runs that are already running when a new thread opens. A cancelled run cannot be told apart from a superseded or manually cancelled run without more state, and its resume would need a full re-run. Cancellation stays off until observation data shows how many runs start before the review bots post.

## Switch, rollout and rollback

The switch is the repository variable `PRKS_REVIEW_AWARE_CI` (Settings, Secrets and variables, Actions, Variables).

1. Merge with the variable unset. Nothing changes.
2. Set `observe`. Gate jobs record what would wait; every test runs. Compare one week with `report`.
3. Set `enforce`.

Rollback: set the variable to `off` (or delete it), then run "Review-aware CI resume" by hand once with no pull request number. With the switch off, that run re-runs every deferred run that is under the attempt and age limits, and each re-run runs its tests. A run at either limit stays held: re-run its failed jobs by hand. Setting `observe` has the same effect on held runs.

## Measurement

`GITHUB_TOKEN=... GITHUB_REPOSITORY=Fooftilly/PRKS python scripts/ci/review_gate.py report --since 2026-12-07T00:00:00Z` prints, for the gated pull request runs since that time:

- `deferred` and `would_defer`: attempts held, or held in observation mode;
- `held_runner_minutes`: job minutes of those attempts;
- `superseded_observed_runs` and `potential_saved_runner_minutes`: observed attempts whose pull request got a newer head, and their job minutes without the jobs that run in full during a deferral (the gate, the plan or scope jobs and the interaction report). The required jobs would still start and fail at once, so this is an upper bound;
- `superseded_deferred_runs` and `estimated_saved_runner_minutes`: runs whose every attempt deferred, with no other job failed, and whose pull request got a newer head, so their tests never ran. A run where another job failed as well (for example the E2E plan) is left out: that failure skips the held jobs without the deferral. A run counts once, however often it deferred. A deferred attempt does not show the cost of the tests it skipped. The estimate is the median job minutes of passing first attempts that did not defer (gate `ran`, `off` or observed) of the same workflow that ran every job the deferral held (packaged bundles or packaged smoke: either one) and had the same scope (the step "Record a scope that skips expensive jobs" marks a change whose plan skips the PostgreSQL helpers, the deployment jobs or the browser tests, and "Record a plan that runs affected tests only" marks an affected-test E2E plan, and "Record a documentation-only unit scope" marks a change whose unit job only validates documentation; E2E pointer capture is never required of a baseline), less the minutes the run's deferred attempts used. It is `0` when no deferred run was superseded, and `null` when a superseded run has no such baseline attempt in the window;
- `gate_overhead_minutes`: job minutes of the gate jobs;
- `deferred_again_after_resume`: re-runs that were held again;
- `median_resume_wait_minutes`: time from a deferred attempt to the start of its re-run;
- `median_time_to_green_minutes`: time from the first attempt to a passing run.

The weekly CI report counts a run that failed only at deferral steps as `deferred`, never as failed or flaky. It reads the jobs of at most 60 pull request runs per gated workflow for this: failed runs, and passing runs with an earlier failed attempt. A run past that limit, or whose jobs could not be read, is `unread`: neither a failure nor a flake.
