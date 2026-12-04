# Dependencies and Vendoring

PRKS deliberately keeps its runtime dependency surface small and makes dependency state auditable.

## Python runtime dependencies

Exact runtime package pins live in `requirements.txt`. PRKS validates the running Python version and installed package versions before normal startup work.

The Docker image installs from `requirements-lock.txt` instead: `requirements.txt` resolved with every transitive package and each distribution's sha256, installed with `pip install --only-binary=:all: --require-hashes`. After changing `requirements.txt`, run `python scripts/lock_runtime_requirements.py` (needs [uv](https://docs.astral.sh/uv/) and network access) and commit both files. The dependency gate fails while the two disagree.

`requirements-licenses.json` records the reviewed license of each package in `requirements-lock.txt`: its version, an SPDX expression and the evidence for it (a license file inside the locked wheel, or an upstream https URL when the wheel holds none). Package metadata alone is not evidence: some wheels have no license field or hold no code. `tests/test_licensing.py` fails when a locked package or version has no entry, when an entry names an SPDX id outside the reviewed AGPL-compatible allowlist in that test, or when wheel evidence does not belong to the locked version. A new license id needs a review of its terms before it goes into the allowlist. A release MUST NOT ship a file whose redistribution license is not established. An entry names a package version, so an update of that package needs a new review. Native libraries that a wheel bundles keep the notices shipped in that wheel.

Development-only Python tooling is declared separately in `requirements-dev.txt` (Playwright for E2E, `openapi-core` for the unit-contract preflight). Contributors who run `python run_tests.py` must install both files; a runtime-only install is enough to run the app, not the fast suite.

The application must not silently install or upgrade packages at runtime.

## Frontend/vendor dependencies

The shipped shell still loads legacy JavaScript plus vendored frontend assets and a vendored/custom PDF viewer. Vendored code must be treated as a tracked dependency rather than an invisible copy.

The Vue 3 application source lives in `frontend-app/` (its own `package.json` and lockfile), including `@tanstack/vue-query` for disposable server state and `@vueuse/core` for selective generic browser lifecycle helpers. `openapi-typescript` is a build-time types generator only: it writes committed compile-time transport types from checked-in OpenAPI artifacts and is not part of `prks-vue.js`. `npm run build` writes the committed runtime bundle `frontend/vue/prks-vue.js`, with component CSS inlined into that file. Node `>=24.15.0 <25` is a build-time tool; the Python application serves that file and does not install npm packages. The Docker builder stage rebuilds every committed frontend output from its lockfile and fails when a file differs from Git. The runtime image has no Node or npm ([Frontend build outputs](https://github.com/Fooftilly/PRKS/blob/master/docs/frontend-build-outputs.md)).

`dependency-inventory.json` records dependency inventory used by the repository's dependency checks.

The production Vue bundle's `frontend/vue/THIRD_PARTY_LICENSES.md` is
generated from `frontend-app/THIRD_PARTY_LICENSES.md`. The production
dependency inventory inside the latter is regenerated from
`frontend-app/package-lock.json` by `npm run build`; keep the original
upstream copyright and license **texts below the inventory** reviewed and
up to date when introducing new libraries. A dependency bump needs a build
commit, not manual editing of every inventory version row. The build rejects
missing package versions, direct-dependency version mismatches, and license
metadata outside a deliberately small reviewed SPDX identifier allowlist
before Vite clears its output. The check does not establish whether an
upstream project's declared license is accurate or whether license changes
require new notices; maintainers must still review those changes.

## Dependency gate

The runtime dependency check is `backend/runtime/dependency_check.py` (run at startup); the repository consistency gate and its CLI are `scripts/dependency_gate.py`. It exists to catch mismatches between declarations, vendored artifacts, and the supported dependency model.

When adding/updating a dependency, update every authoritative declaration/inventory required by the gate rather than patching only the file that first fails.

[Supply-Chain Coverage](https://github.com/Fooftilly/PRKS/blob/master/SECURITY.md#supply-chain-coverage) in SECURITY.md shows which check covers each third-party component, and which components have no automatic update or vulnerability signal.

## Distribution and licensing

The project's own code is published under AGPL-3.0-only; this does not
change the licenses of vendored third-party works. See the root
[third-party notices](https://github.com/Fooftilly/PRKS/blob/master/THIRD_PARTY_NOTICES.md) and keep each vendored
`LICENSE`, `LICENSES/`, copyright header and any required upstream notices
intact when rebuilding or distributing artifacts.

PyMuPDF is offered by its upstream publisher under AGPL terms or a
separate commercial agreement. Anyone choosing a different license for a
distribution must independently satisfy that dependency's licensing terms.
Do not present this project's AGPL license as a grant over PyMuPDF.

## PDF viewer

The PRKS PDF viewer has its own tooling/documentation under `tools/pdf-viewer/` and vendored output under `frontend/vendor/prks-pdf-viewer/`.

Treat viewer source and built/vendor artifacts according to the repository guidance; do not hand-edit generated output when the source/build path should own the change.

## Platform-aware instructions

Installation/remediation commands shown to users should account for the platform/package-management context. In particular, PEP 668 distributions must not be instructed to bypass their package manager with unsafe global pip flags, and an interpreter without pip must not be told to run `python -m pip`: the gate suggests `uv pip install --python <interpreter>` when `uv` is on `PATH`, otherwise `python -m ensurepip --upgrade` followed by pip, and when the interpreter has no ensurepip either, it points to installing uv.

## Maintainer dependency-update helpers

CI installs Python dependencies through `python scripts/ci/install_pinned_python.py PROFILE`
(`runtime`, `unit`, `postgres`, `plan`, or `e2e`). The helper reads only exact
`name==version` declarations in `requirements.txt` and `requirements-dev.txt`,
selects the intended subset, and installs those pins with an argument-list
subprocess and binary-only policy. The workflow files must never maintain
second copies of those version strings.

Dependabot opens one weekly pull request for every ecosystem (pip, each npm
directory, Docker, GitHub Actions), majors included; security updates arrive
separately. It cannot rebuild committed outputs, so land the batch through one
follow-up PR that adds the rebuild, and revert a breaking major there while adding
an `ignore` rule for it in `.github/dependabot.yml` until it is migrated.
The advisory "Dependency impact summary" job lists each changed direct pin
(packages, Python pins, Docker base images per stage, and Action pins by their
`# vX.Y.Z` note) with its update type (major, minor, patch) and names every
major as migration work, not routine maintenance. A Python base image that
changes its major or minor series is a runtime migration, also not routine.
A downgrade needs a compatibility review. The routine verdict covers only the
direct pins: the job lists changed lockfiles, but does not classify their
transitive versions.
Only a leading version counts: a digest, Git ref or alias carries none. A pin
without a readable version is "unknown"; the job then MUST NOT call the batch
routine.
The `Dockerfile` pins its base images by digest; Dependabot moves the digest when
the tag gets a new image, and the dependency gate fails on a `FROM` without one.
The gate also fails when the Node builder image is outside the `frontend-app`
`engines` range.
When the batch touches several npm islands, rebuild each one: the gate run at
the end of each refresh reports the islands not yet rebuilt, so only the last
refresh is expected to pass.

For an npm dependency PR, rebuild the affected island with
`python scripts/build_frontend.py --write --island frontend-app`,
`frontend-vendor`, `research-graph`, or `pdf-viewer` as the island
(`bash scripts/refresh_dependency_artifacts.sh <island>` is the same).
This installs the directory's locked dependencies, executes its existing
deterministic build, runs the offline repository dependency gate, and fails
when the build changed a file outside the island's declared outputs. Review
and commit the resulting bundle, dependency manifest, service-worker revision,
and licensing notices; do not suppress the build-consistency checks.

This is a maintainer-only operation, never part of application startup or
a blanket automatic write to untrusted pull-request branches.

## Python version migration

PRKS supports one Python series at a time. CI does not test the old and the
new series side by side. Support for two series at once is out of scope until
a deployment needs it.

A Python version migration MUST change these pins in one pull request:

- `python_min_version` in `dependency-inventory.json`;
- every `FROM python:` stage in the `Dockerfile`;
- every `python-version` in `.github/workflows/`;
- `target-version` in `ruff.toml` and `pythonVersion` in both Pyright
  configurations;
- `--python-version` in `scripts/lock_runtime_requirements.py`, and a fresh
  `requirements-lock.txt` from it;
- each pin in `requirements.txt` and `requirements-dev.txt` that has no wheel
  for the new series;
- the Python version in `README.md`, `AGENTS.md` and Getting Started.

The dependency gate fails when a `Dockerfile` stage differs from
`python_min_version`. `tests/test_dependency_gate.py` also fails when a
workflow, Ruff, Pyright or lock-command pin differs.

The migration MUST pass full CI on the new series. Its workflow edits make the
E2E gate run the complete suite, and its `Dockerfile` edit runs the full
packaged suite. The Deployment validation gate builds the new image, then runs
the runtime smoke with a backup and restore round trip and the PostgreSQL
Compose acceptance: migrations, restarts, a migrate killed mid-bump, stale
database copies and a recreated volume. When the image Python series changes,
it also upgrades a Library from the base image to the new image. The release
workflow repeats that upgrade from the latest published release.

Existing Libraries MUST keep working after the migration.

## Update discipline

A dependency update is complete only when:

- runtime/dev declarations are correct;
- vendored/build artifacts are refreshed where applicable;
- dependency inventory/gate passes;
- targeted tests pass;
- browser behavior is checked when the dependency affects the UI/viewer.
