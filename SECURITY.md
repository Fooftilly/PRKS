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

## Automated Scan Reports

The public weekly CI report MAY show the state and the aggregate finding counts of the Grype and Schemathesis scans, and a notice when the count of new findings is not zero. It MUST NOT show a CVE id, package name, request, response or payload. The scan runs are public in this repository, so the counts disclose nothing that the runs do not already show.

## Vulnerability Triage

This section applies to the Grype scan of the built runtime image (`runtime-sbom-pilot.yml`), Dependabot alerts and GitHub Dependency Review. The scans are advisory. They do not block a pull request.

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

When a GitHub release is published, the same workflow builds the image of the release tag and attaches its SPDX SBOM (`prks-runtime.spdx.json`) to the release. A read-only job builds the image, exports the SBOM, checks the APT versions and uploads the checked SBOM; a second job, the only one with `contents: write`, attaches it. Only a failure of the build, the SBOM export, the APT check or the attachment itself stops the asset. The advisory Grype scan also runs for the release, in parallel and as on any other run; it cannot block or skip the asset. The release does not get the Grype results, because the vulnerability database changes after the release. License attribution stays in the image (`LICENSE`, `THIRD_PARTY_NOTICES.md`, `requirements-licenses.json`), and the SBOM carries each package's declared license. Release builds do not freeze APT on `snapshot.debian.org`, and the image is not byte-reproducible.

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

PRKS has built-in sign-in. By default (`PRKS_AUTH=session`) every account signs in with a password, and every `/api/` request needs a signed-in session and is checked against the account's role in the Library (owner, editor or reader). The exceptions are the sign-in routes themselves (`POST /api/login`, `GET /api/session`, `POST /api/logout`), the application's static page and assets, the `/healthz` and `/readyz` probes, which answer only a status code, and `GET`/`HEAD /api/setup`, which answer only the setup state (`ready` once setup is done); none of them returns Library data. Only while a new instance waits for setup does `POST /api/setup` create the owner, with a one-time setup token (same-origin check and a limit on refused tokens; see [docs/admin-bootstrap.md](docs/admin-bootstrap.md)); once setup is done it answers `409 already_ready` without reading the request. The other mode, `loopback-owner`, acts as the owner without a password. The server starts it only for a disposable testing instance (`--testing`) bound to a loopback address, and answers only loopback peers. Sign-in is described in [docs/login-security.md](docs/login-security.md).

Direct runs bind to loopback by default, and Docker Compose publishes to host loopback by default. PRKS serves plain HTTP unless `PRKS_TLS_CERT_FILE` and `PRKS_TLS_KEY_FILE` are set, when it serves HTTPS itself (`Secure` cookies, `Strict-Transport-Security`, an `https` origin check). Exposing it beyond a trusted network is supported only over HTTPS: behind an HTTPS reverse proxy (`PRKS_PUBLIC_ORIGIN`, `PRKS_TRUSTED_PROXIES`; recommended for the internet), or with PRKS's own TLS, configured as [docs/https.md](docs/https.md) and [Security and Operations](docs/wiki/Security-and-Operations.md) describe. PRKS does not obtain or renew certificates; keeping its certificate valid, and restarting after renewal, is the operator's part.

A bypass of sign-in, sessions, the sign-in attempt limits, the Library role checks or the cross-origin checks is a security issue and should be reported privately, as should a bypass of the documented network, Host, storage or input-validation protections. Reports that only show one of the following are not, by themselves, considered vulnerabilities:

- a `loopback-owner` testing instance acting as its owner for loopback clients, as documented;
- password guessing within the documented attempt limits;
- an attack that needs PRKS exposed over plain HTTP, behind a proxy configured other than as documented (for example a `PRKS_TRUSTED_PROXIES` entry that is not the proxy), or serving an expired, untrusted or leaked certificate.

## Security Updates

Security fixes will normally be committed to the supported branch and may be accompanied by a GitHub Security Advisory when appropriate. Users should update to the latest supported revision after a security fix is published.

PRKS does not currently operate a bug bounty program or guarantee monetary rewards for vulnerability reports.
