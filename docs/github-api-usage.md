# GitHub API usage in CI

PRKS automation calls the GitHub REST and GraphQL APIs. This page lists who calls them, which quota each call uses, how the scripts handle rate limits, the optional PRKS CI GitHub App, Dependency Review recovery, and how to read the usage.

## Quotas

Limits from GitHub's documentation ("Rate limits for the REST API", "Rate limits and query limits for the GraphQL API"), checked 2026-12-08:

| Credential | REST primary | GraphQL primary |
|---|---|---|
| `GITHUB_TOKEN` of a workflow job | 1,000 requests per hour per repository, shared by every job of the repository | 1,000 points per hour per repository |
| GitHub App installation | 5,000 per hour, plus 50 per repository or user above 20, at most 12,500 | the same |

- Secondary limits apply to every credential: at most 100 concurrent requests, 900 REST points per minute (a read costs 1 point, a write 5), and about 80 content-creating requests per minute.
- An exhausted REST quota answers 403 or 429 with `x-ratelimit-remaining: 0`. A secondary limit answers 403 or 429 with a message or a `retry-after` header.
- An exhausted GraphQL quota answers HTTP 200 with an error of type `RATE_LIMITED`.
- `GET /rate_limit` does not use the primary quota. A conditional request answered 304 does not either.

Every job that uses `${{ github.token }}` draws from the one repository quota. A burst in one workflow makes unrelated jobs fail, as Dependency Review did on PR #1733 (run 48035328949, "API rate limit exceeded for installation").

## Consumers

Measured window: 2026-12-08 08:55 to 10:05 UTC, the 70 minutes before that failure, 15 open pull requests. 418 workflow runs were created; a run count is not a request count, so the per-run requests below come from the request-count tests.

| Consumer | Credential | Runs in the window | REST requests per run |
|---|---|---|---|
| Integration freshness (`scripts/ci/integration_freshness.py`) | job token | 15 | 1 + 2 per open pull request; after a master merge, also the file list and one read per changed code file of every pull request, and one status history read (one page per 100 statuses) per written verdict and per unchanged head (the same read gives the last verdict when the GraphQL list is unavailable) |
| Integration freshness, Record the tested master (`integration_freshness.py --record`) | job token | 1 per pull request event | 1 status read + at most 1 status write; the shadow classifier makes none |
| Review-aware CI resume (`scripts/ci/review_gate.py resume`) | job token, or App for reads | 29 run, 47 skipped | 1 pull request + 4 run lists + 1 job list per failed run; the sweep did this for every open pull request |
| Minimize noisy review bot comments | job token | about 44 | 1 comment or review read, plus GraphQL for noise |
| Review-aware CI gate (`review_gate.py decide`) | job token | 4 per pull request push | GraphQL only |
| Wait for Test Gate (`scripts/ci/test_gate_wait.py`) | job token | 1 per pull request push that runs browser tests | 1 run list per minute of the wait, at most 26, + 1 job list after a failed Test Gate. While GitHub has errors: at most 26 of each list, each read with up to 3 attempts |
| Weekly CI report, Master CI, SonarCloud coverage source | job token (report: App for reads) | nightly or weekly | hundreds per run |
| Collect CI statistics (`scripts/ci/ci_stats.py collect`) | App for reads when set, else job token | nightly, or by hand | per day: the run listings, at most 3,000 job list requests and 1,000 class requests with the App (300 and 150 with the job token); stops while 1,000 (400) requests are left |
| Third-party actions: CodeQL, Dependency Review, Mergify upload, SonarCloud, Anchore | job token or their own | per pull request | not measurable from PRKS |

## Request reductions

Measured with a harness that ran master's scripts and the new ones against one fake GitHub with 15 open pull requests. The unit tests assert the same counts:

| Workload | REST before | REST after | GraphQL |
|---|---|---|---|
| Freshness run, no verdict changed | 31 | 1 | +1 |
| Freshness run after a master merge (15 pull requests, 10 changed files each) | 226 | 31 (15 of them status writes) | +1 |
| Resume for one pull request, threads open | 6 | 2 | 1 |
| Resume for one pull request, threads resolved, one re-run | 10 | 7 | 1 |
| Resume for one pull request, no failed run | 5 | 2 | 0 |
| Resume sweep, 15 pull requests, 2 with a deferred run | 67 | 9 | 2 |
| Bot comment that is not noise | 1 | 0 | 0 |

How:

- Freshness lists the open pull requests with each head's last verdict in one GraphQL query, reads master's tip once at the start and once after the sweep (a head skipped as unchanged is judged again when master moved meanwhile, and is an error when master keeps moving; a rate limit stops the run before any further write and names the heads left for the next run), and lists and reads pull request files with git (GitHub serves every pull request head by SHA, fork heads included). The API stays the fallback when git cannot answer or the query answer is incomplete.
- The resume lists every workflow's runs of a head in one request, reads the threads before any job list, and the sweep starts from one list of failed runs instead of a run list per open pull request.
- The bot comment job classifies a new comment from its event first; only a possible match reads the live comment. An edit has its own event.
- Master CI reads its waiting runs from one run list per poll, and does not poll a spent quota before it resets. It waits at most 15 minutes in total for resets. A later reset stops the night as failed: the runs go on, and the next night reads them.
- The SonarCloud coverage source polls every 60 seconds instead of 30 and reads a finished run's artifacts once.
- Dependency Review skips its scan when no dependency changed (see below).

Remaining large consumers: third-party actions in every pull request run, the weekly CI report (bounded by its read budgets), and the status writes after each master merge.

## Rate-limit handling

PRKS-owned scripts send requests through `scripts/ci/github_api.py`:

- It tells apart a primary limit, a secondary limit, an authentication failure (401), a permission failure (403 without a rate limit), a refused request (400, 404, 409, 410, 422) and a server or network failure.
- A rate limit is awaited only while the wait fits the run's wait budget (90 seconds by default; 10 for the review gate, 60 for the resume). Otherwise the script stops at once with the reset time. A runner never idles for a quota reset.
- A server or network failure is retried, with exponential backoff and jitter, only for a request that changes nothing (GET and GraphQL queries). A write whose result is unknown is never repeated; the next run reads the state again. A write that got a rate-limit answer is repeated, because GitHub refuses before it acts.
- Missing or malformed rate-limit headers count as unknown, never as quota left.
- Each run has an attempt limit per request and can have a request budget.
- A failed lookup is never a pass. The review gate runs the tests, the resume re-runs nothing, freshness sets `error`.

## PRKS CI GitHub App

An optional private GitHub App gives the API-heavy trusted jobs their own quota. Its token only reads. Every write (re-runs, statuses, issue comments) keeps the job's `GITHUB_TOKEN`.

Jobs that use it: "Resume deferred tests" (`review-aware-ci-resume.yml`), "Weekly CI report" (`scheduled-report.yml`) and "Collect CI statistics" (`ci-stats.yml`). All three run default-branch code only and never check out pull request code. The first two run from `schedule`, `workflow_run` or `workflow_dispatch` on `master`; "Collect CI statistics" runs from `schedule` or `workflow_dispatch` on `master`. The three share the installation quota, so "Collect CI statistics" stops while 1,000 requests of it are left. Master CI does not use it: it waits for up to 150 minutes, and an installation token expires after one hour.

Without the App, these jobs use the job token, as before. With the variable set but the key missing or wrong, the token step fails, so the job fails visibly.

### Setup (maintainer)

1. Create a GitHub App owned by `Fooftilly`: Settings, Developer settings, GitHub Apps, New GitHub App.
   - Name: `PRKS CI` (any free name). Homepage: the repository URL. Webhook: off.
   - Repository permissions, all **Read-only**: Actions, Checks, Contents, Issues, Metadata, Pull requests. Nothing else, and no account permissions.
   - Where can this GitHub App be installed: Only on this account.
2. Generate a private key (a `.pem` file) on the App's page.
3. Install the App on `Fooftilly/PRKS` only ("Only select repositories").
4. In the repository: Settings, Environments, New environment `prks-ci-app`.
   - Deployment branches and tags: Selected branches, add `master`.
   - No required reviewers and no wait timer: the jobs run unattended.
   - Environment secret `PRKS_CI_APP_PRIVATE_KEY`: the whole `.pem` file.
5. Repository variable (Settings, Secrets and variables, Actions, Variables) `PRKS_CI_APP_CLIENT_ID`: the App's Client ID.
6. Delete the downloaded `.pem` file. Run "Review-aware CI resume" by hand with `dry_run`; its summary line "GitHub API" shows `app:core` quota of 5000.

The jobs set `deployment: false`, so they create no deployment records.

### Rotation

Generate a second private key on the App page, replace `PRKS_CI_APP_PRIVATE_KEY`, run the resume by hand once, then delete the old key on the App page.

### Revocation and rollback

- Rollback: delete the variable `PRKS_CI_APP_CLIENT_ID`. The jobs read with the job token again.
- Revocation: delete the App's private keys, or suspend or uninstall the App. Delete the variable too, or the jobs fail at the token step.
- A leaked token expires within one hour and only reads.

## Dependency Review

`dependency-review.yml` keeps three results apart:

- a completed scan without findings: the job passes;
- a completed scan with findings: the job passes with warnings (`warn-only`, the advisory policy);
- a scan that did not complete: the job fails.

Before the scan:

- "Decide whether dependencies changed" compares the merge with master in git. The scan runs when a dependency manifest or the Dockerfile changed, or when a workflow or local action changed an action or reusable workflow reference: a job or step `uses`, or an action's `runs` steps and image. An edit that keeps every reference changes nothing the dependency graph tracks, so the scan is skipped and the summary says so. Any doubt runs the scan: a runner without PyYAML, a file that does not parse, or a shape the script does not know.
- "Check the API quota for the scan" reads `GET /rate_limit`. With fewer than 20 core requests left, the scan does not start.

When the scan did not complete, "Name why the scan did not complete" names the cause:

- The quota check stopped the scan. Its own answer is kept: a quota read later may have renewed.
- The scan failed and the quota is spent now.
- The scan failed on its first attempt with quota left. A secondary rate limit leaves no trace in the core quota, and the step outcome carries no error text, so the first failure gets one re-run.

These fail the step "Retry after the API quota resets". While `PRKS_REVIEW_AWARE_CI` is `observe` or `enforce`, the resume sweep re-runs it; otherwise a person re-runs the job. A failure on a later attempt with quota left fails "Dependency review could not complete".

Recovery: the review-aware CI resume re-runs a job that failed only at the quota step, once the job token has at least 100 core requests left, under the same attempt and age limits as deferred runs. Its run summary shows such runs as `waiting` until then. The resume runs while `PRKS_REVIEW_AWARE_CI` is `observe` or `enforce`. Any time, "Re-run failed jobs" on the run page works too.

Dependency Review does not use the App: its job runs on `pull_request`, where a branch could change the workflow and read the key.

## Monitoring

Each script run prints one notice `PRKS API usage` with a JSON record: requests by REST and GraphQL and by credential, the 12 busiest routes, status counts, retries and wait seconds, primary and secondary rate-limit answers, failures, unknown write results, deferred and avoided work, and the lowest quota seen per credential and resource. It holds no token, header value or answer body. The step summary has a one-line version.

The weekly CI report (`scheduled_report.py ci`) has a "GitHub API" section (`scripts/ci/api_usage.py`). For each instrumented job it reads the records of up to 6 newest runs in the window:

- Measured: the sum of the sampled records, every attempt of a run included. A run counts as unread, never as zero, when its job list is incomplete, a read fails, or a job that ran has no valid record (for example a run of older code). A rate limit stops the reading. The records read before it stay, the runs it did not finish count as unread, and the workflows not yet read show as not read. The reading also stops while the job token has fewer than 200 requests left, so the report can still publish. When the reads use the job token, a rate limit fails the report run before any write: the next run publishes.
- Estimated: the sampled mean per run times the workflow's run count in the window. A workflow with no sample has no estimate.
- The lowest quota seen per credential, and the work deferred or avoided.
- Not measured: third-party actions (Dependency Review, CodeQL, zizmor online audits, the App token action, artifact actions), `actions/github-script` steps, `gh` CLI steps and the E2E selection accuracy report. Their use shows only as the quota they leave. SonarCloud is sampled from its dispatched runs only: its pull request runs print no record.

The section costs about 130 requests a week.

## Troubleshooting

- "GitHub API core quota exhausted ... it resets at HH:MM:SS UTC": wait for the reset or re-run after it. Find the busy workflow in the usage notices of the last hour.
- 401 from the App token: the key was rotated or revoked; see Rotation.
- 403 "Resource not accessible by integration": a permission is missing on the App or in the job; it is not a rate limit and is never retried.
