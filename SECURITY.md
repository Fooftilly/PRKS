# Security Policy

## Supported Versions

PRKS does not currently publish versioned stable release branches. Security fixes are applied to the current `master` branch.

| Version | Supported |
| ------- | --------- |
| Current `master` | :white_check_mark: |
| Older commits, snapshots, and forks | :x: |

If you are running an older checkout, update to the latest supported revision before reporting an issue that may already have been fixed.

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately.

The preferred reporting channel is GitHub's private vulnerability reporting for this repository:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Include a concise description of the issue, affected component, reproduction conditions, and potential impact.

If private vulnerability reporting is not available, do not post exploit details, secrets, private data, or a full proof of concept in a public issue. Instead, open a minimal public issue stating that you need a private security-reporting channel, without disclosing sensitive technical details.

When reporting a vulnerability:

- Test only against systems and data you own or are explicitly authorized to test.
- Use the smallest reproduction necessary to demonstrate the problem.
- Do not include real research-library contents, credentials, private URLs, database contents, backups, or other sensitive data.
- Note the PRKS revision or commit you tested and whether you were running directly or with Docker.
- Describe any relevant deployment details, such as bind address, reverse proxy, or trusted-host configuration, without including secrets.

Maintainers will make a best effort to acknowledge a report within 7 days and provide a triage decision or meaningful status update within 14 days. Complex issues may require additional time. If a report is accepted, the goal is to coordinate remediation and disclosure so users have a reasonable opportunity to update before technical details are made public. If a report is declined, an explanation will be provided when practical.

Please do not publicly disclose an unresolved vulnerability before the maintainer has had a reasonable opportunity to investigate and prepare a fix.

## Secure Development

The rules for writing and reviewing PRKS code, and the security evidence that each pull request records, are in [docs/secure-coding.md](docs/secure-coding.md). The threat model is [docs/threat-model.md](docs/threat-model.md); the OWASP ASVS 5.0.0 verification matrix, with its proposed exceptions and ranked remaining work, is [docs/asvs-verification.md](docs/asvs-verification.md).

## Automated Scan Reports

The public weekly CI report MAY show the state and the aggregate finding counts of the Grype and Schemathesis scans, and a notice when the count of new findings is not zero. It MUST NOT show a CVE id, package name, request, response or payload. The scan runs are public in this repository, so the counts disclose nothing that the runs do not already show.

## Vulnerability Triage

This section applies to the Grype scan of the built runtime image (`runtime-sbom.yml`), Dependabot alerts and GitHub Dependency Review. The scans are advisory. They do not block a pull request.

A maintainer MUST give each finding at Critical or High severity, and each Dependabot alert, one of these decisions:

- **Not shipped.** The package is not in the runtime image, for example a development-only npm package in `frontend-app/`.
- **Not reachable.** The package is in the image, but PRKS does not use the affected function, and no input from a PRKS user reaches it. The decision MUST name the reason in one line, for example "QUIC only" or "setuid tool; the container runs unprivileged".
- **Fixed by an upgrade.** A fixed version exists or is expected in the base image, Debian or Python. The fix arrives with the next base-image digest update or dependency update.
- **Needs a fix.** PRKS can reach the vulnerable code. Treat it as a private vulnerability report, as above. Do not describe it in a public issue.

A decision other than "needs a fix" is an exemption. Every exemption:

- MUST record the package, the advisory id, the decision and the date of the decision;
- MUST expire 90 days after that date, or at the next base-image digest update, whichever comes first;
- MUST be decided again when it expires, when the severity rises, or when the advisory is shown to affect PRKS.

Record exemptions as a comment on the release-security tracking issue (#861) or in the pull request that makes the decision. Public text MUST NOT go further than the package, the advisory id, the decision and its one-line reason. It MUST NOT contain exploit details, vulnerable PRKS code paths or a proof of concept. A finding that is not decided is not exempt: it stays in the weekly report as a new or persistent finding. Do not add a scanner ignore rule to hide a finding.

## Release Images and SBOM

The `Dockerfile` pins each base image by tag and digest (`python:3.14-slim@sha256:…`). The dependency gate fails on a `FROM` line without a digest. Dependabot's `docker` ecosystem updates the digest when the tag gets a new image, so Debian and Python security fixes arrive as a weekly pull request.

The image installs `qpdf` with APT from the Debian release of the base image. APT versions are not pinned: they follow Debian point releases and security updates. Each scan records their exact versions: the SPDX SBOM lists every Debian package with its version, and the job summary lists `qpdf` and each Debian package that it needs. The summary step, and the release SBOM check, fail when the SBOM has no version for a package that the `Dockerfile` installs with APT.

The `Release` workflow (`.github/workflows/release.yml`, [releases](docs/releases.md)) never rebuilds the release images, one for amd64 and one for arm64. It exports an SPDX SBOM (`prks-runtime-amd64.spdx.json`, `prks-runtime-arm64.spdx.json`) from each tested image archive, checks the APT versions in it, and keeps it for the publish job. That job, the only one with write permissions, attests the build provenance of each SBOM and attaches both to the GitHub Release with the image digest and the source archive. A failure of the export or the APT check stops the release. The Grype scan of the SBOM is advisory: no job needs it, so it cannot block or skip a release. The release does not get the Grype results, because the vulnerability database changes after the release. License attribution stays in the image (`LICENSE`, `THIRD_PARTY_NOTICES.md`, `requirements-licenses.json`), and the SBOM carries each package's declared license. The release SBOM format is SPDX JSON only. A CycloneDX SBOM MUST NOT be added without a concrete interoperability requirement. Release builds do not freeze APT on `snapshot.debian.org`, and the image is not byte-reproducible. A byte-reproducible image is a separate task under #77, deferred beyond 1.0.

## Supply-Chain Coverage

This table shows which check covers each third-party component. "Image SBOM" is the Syft SBOM of the built runtime image, which the Grype scan reads. Dependabot alerts and Dependency Review read the dependency graph of the manifests in the repository.

| Component | Version source | Updates | Vulnerability signal | Image SBOM |
| --- | --- | --- | --- | --- |
| Python runtime packages | `requirements-lock.txt` (hashes; dependency gate) | Dependabot `pip` | Dependabot alerts, Dependency Review, Grype | Yes |
| Python interpreter and Debian packages of the base image | `Dockerfile` digest | Dependabot `docker` | Grype | Yes |
| `qpdf` and the Debian packages it needs | Debian release of the base image (APT, no version pin) | Each rebuild that does not reuse a cached APT layer installs the current Debian versions, with or without a digest update | Grype | Yes, with exact versions |
| Native libraries inside Python wheels (for example MuPDF in PyMuPDF) | Wheel version | With the wheel | Only advisories filed against the Python package | Only as the Python package |
| Browser code built from npm (`tools/frontend-vendor`, `tools/pdf-viewer`, `tools/research-graph`, `frontend-app`) | `package-lock.json` (every checkout, CI job and image builds the output from it; the dependency gate checks each build) | Dependabot `npm` | Dependabot alerts, Dependency Review | No |
| Inter font, CSL styles and locales | `VERSION` files with sha256 | None | Not applicable (data) | No |
| PostgreSQL image (`docker-compose.yml`, `scripts/ci/pull_postgres.sh`, `scripts/dev-postgres`) | Tag and digest | None | None | No |
| Caddy image of the documented D4 proxy (`docs/https.md`; deployment validation runs it) | Tag and digest | None | None | Not shipped |
| GitHub Actions | Commit SHA | Dependabot `github-actions` | Dependency Review, zizmor, CodeQL (`actions`) | Not applicable |
| Build-only tools (Node.js on CI runners and in the Docker builder stage, npm development packages) | Node.js major in workflows; `Dockerfile` digest; lockfiles | Dependabot `npm` for packages, `docker` for the builder image | Dependabot alerts | Not shipped |

CodeQL (Python, JavaScript/TypeScript, Actions) and SonarCloud analyze PRKS code, not third-party components.

The image SBOM has no npm packages: the image holds the built browser code but no package manifest. The npm lockfiles are the record for that code. These components have no automatic update or vulnerability signal: the PostgreSQL image, the Caddy image in `docs/https.md`, and native libraries inside wheels apart from the Python package's own advisories. A maintainer MUST check them by hand when the Python dependencies, the PostgreSQL version or the Caddy version change.

## CI Workflow Security

These rules apply to every workflow in `.github/workflows/`. `tests/test_workflow_supply_chain.py` enforces them, and zizmor reports other findings to code scanning.

- Each workflow MUST declare top-level `permissions` with no write scope. A job that writes MUST declare only the write scopes that it needs.
- Each action MUST be pinned to a full commit SHA, with the version in a comment. Dependabot updates the pins.
- Each `actions/checkout` MUST set `persist-credentials`. Only a job that pushes with the job-scoped `GITHUB_TOKEN` MAY set it to `true`.
- A workflow that runs on `pull_request_target`, `workflow_run`, `issue_comment` or `pull_request_review_comment` MUST NOT check out pull-request code or use `actions/download-artifact`. It checks out the default branch only. Only one job in such a workflow MAY download artifacts of another run: the weekly CI report in `scheduled-report.yml`. It runs only on schedule or manual dispatch on master, never for a `workflow_run` event, and reads only artifacts of master runs of this repository.
- A job with a write permission, and a job that runs for a release, MUST NOT restore a cache. Caches of pull-request runs stay in their pull-request scope, so they cannot reach master or release jobs.
- Each container image in a workflow or in `docker-compose.yml` MUST be pinned by tag and digest. Every place that runs PostgreSQL uses the same pin.
- Secrets go only to the step that needs them. A pull request from a fork gets no secrets and a read-only token.
- Grype and Dependency Review MUST stay advisory: they MUST NOT fail a pull request (`fail-build: false`, `warn-only: true`), and they are not required checks in branch protection. The maintainer decided this on 2026-11-30 (#861).
- Only `review-aware-ci-resume.yml` MAY re-run pull request runs (`actions: write`). It runs default-branch code, re-runs only the failed jobs of a run that Review-aware CI deferred, and never resolves threads, approves, merges or publishes a check (`docs/review-aware-ci.md`).
- Only the `publish` jobs of `release.yml` and `nightly.yml` MAY use `attestations: write` or `packages: write`. Only they and the `deploy` job of `ci-stats.yml` MAY use `id-token: write`. The job in `master-ci.yml` that calls `nightly.yml` names the same rights, because a called workflow cannot get more than its caller.
- The `publish` job of `release.yml` runs in the `release` environment, which MUST require the maintainer's review, and only after a job has checked that it does. It checks out no code, verifies every file against the checksums that the earlier jobs recorded, pushes both tested images by digest and their list under the tag, and attests the list, both images, both archives and both SBOMs before it creates the release.
- The `publish` job of `nightly.yml` needs no approval. It runs only on `master`, after every gate passed on exactly its commit. It checks out no code, verifies the tested file against the recorded checksums, and refuses each tag that is not `nightly-<date>-<commit>`. It deletes only the versions that a job without write rights chose (`docs/releases.md`, "Nightly images").
- The `deploy` job of `ci-stats.yml` publishes the CI statistics page. It MAY have `pages: write` and `id-token: write`, because `actions/deploy-pages` needs both. It runs in the `github-pages` environment (default branch only), checks out no code, and has one step: `actions/deploy-pages`.
- A release publishes the files that its build jobs made and its test jobs tested. Nothing is rebuilt after the tests, and nothing is published when the image of one processor fails (`docs/releases.md`).

Verify a release with `gh attestation verify oci://ghcr.io/fooftilly/prks@<digest> --repo Fooftilly/PRKS` and `gh attestation verify prks-runtime-<processor>.spdx.json --repo Fooftilly/PRKS`.

## Security Scope

Reports are especially useful when they involve issues such as:

- unauthorized access to PRKS data beyond the documented deployment boundary;
- bypasses of sign-in, sessions, sign-in attempt limits, or Library role checks;
- bypasses of Host, Origin, path, upload, or storage-root validation;
- path traversal or unintended filesystem access;
- server-side request forgery or unsafe remote-resource handling;
- arbitrary code execution or command execution;
- injection vulnerabilities;
- unsafe backup or restore behavior;
- exposure of private research content through logs, API responses, caches, or generated files;
- security boundary failures in PDF, image, archive, or other untrusted-input processing;
- vulnerabilities in bundled or runtime dependencies that materially affect PRKS.

PRKS has built-in sign-in. By default (`PRKS_AUTH=session`) every account signs in with a password and then a passkey (or a one-time recovery code), and every `/api/` request needs a signed-in session and is checked against the account's role in the Library (owner, editor or reader). The exceptions are the sign-in routes themselves (`POST /api/login`, its second step `POST /api/login/passkey` or `POST /api/login/recovery`, which need the waiting sign-in cookie that a right password sets, `GET /api/session`, `POST /api/logout`), the application's static page and assets, the `/healthz` and `/readyz` probes, which answer only a status code, and `GET`/`HEAD /api/setup`, which answer only the setup state (`ready` once setup is done); none of them returns Library data. Only while a new instance waits for setup does `POST /api/setup` create the owner, with a one-time setup token (same-origin check and a limit on refused tokens; see [docs/admin-bootstrap.md](docs/admin-bootstrap.md)); once setup is done it answers `409 already_ready` without reading the request. `POST /api/account/setup` sets the password of an account with a one-time code that a Library owner or the host operator issued for it, and registers the account's first passkey: it needs no session, but the code itself, which is single use, expires after 72 hours and is checked before any password hash; it returns no Library data and starts no session. `POST /api/account/setup/passkey` returns the passkey options for a live code and nothing else. The other mode, `loopback-owner`, acts as the owner without a password. The server starts it only for a disposable testing instance (`--testing`) bound to a loopback address, and answers only loopback peers. Sign-in is described in [docs/login-security.md](docs/login-security.md).

Password sign-in requires HTTPS, except on a direct run bound to a loopback address with no proxy (and a `--testing` instance): there PRKS may serve plain HTTP to browsers on the same host. The server enforces this at start and on every request; it refuses any other plain-HTTP setup, and a forwarded header on plain HTTP refuses the request. Docker Compose therefore always serves HTTPS. HTTPS comes from PRKS's own TLS (`PRKS_TLS_CERT_FILE`, `PRKS_TLS_KEY_FILE`; `Secure` `__Host-` cookies, `Strict-Transport-Security`, an `https` origin check) or from an HTTPS reverse proxy (`PRKS_PUBLIC_ORIGIN` with `PRKS_TRUSTED_PROXIES`; recommended for the internet), whose address is then the only peer PRKS answers over plain HTTP. Configure them as [docs/https.md](docs/https.md) and [Security and Operations](docs/wiki/Security-and-Operations.md) describe. PRKS does not obtain or renew certificates; keeping its certificate valid, and restarting after renewal, is the operator's part.

A bypass of sign-in, sessions, the sign-in attempt limits, the Library role checks or the cross-origin checks is a security issue and should be reported privately, as should a bypass of the documented network, Host, storage or input-validation protections. Reports that only show one of the following are not, by themselves, considered vulnerabilities:

- a `loopback-owner` testing instance acting as its owner for loopback clients, as documented;
- password guessing within the documented attempt limits;
- an attack that needs PRKS exposed over plain HTTP, behind a proxy configured other than as documented (for example a `PRKS_TRUSTED_PROXIES` entry that is not the proxy), or serving an expired, untrusted or leaked certificate.

## Security Updates

Security fixes will normally be committed to the supported branch and may be accompanied by a GitHub Security Advisory when appropriate. Users should update to the latest supported revision after a security fix is published.

PRKS does not currently operate a bug bounty program or guarantee monetary rewards for vulnerability reports.
