# Frontend build outputs

This page lists the frontend files that a build writes, the build that writes each one, and the checks that keep them in step with their inputs. Git holds only the inputs. Every checkout, CI job, image and release builds the outputs from the lockfiles.

Node and npm are build tools only. A PRKS runtime never runs them, and the Docker runtime image does not contain them.

## Build command

```bash
python scripts/build_frontend.py
```

This is the one build entry point. It needs Node 24 and npm on `PATH` and the npm registry. Run it once after a clone, and again after a pull or an edit that changes a frontend input. It rebuilds only the islands whose inputs changed.

| Command | Effect |
| --- | --- |
| `python scripts/build_frontend.py` | Builds every stale island, then the final outputs, then checks the result. |
| `python scripts/build_frontend.py --clean` | Removes the outputs of every island and builds all of them again. |
| `python scripts/build_frontend.py --island NAME` | Builds one island only (`frontend-vendor`, `research-graph`, `pdf-viewer`, `frontend-app`). |
| `python scripts/build_frontend.py --check` | Checks the build without building. It needs no Node. |
| `python scripts/build_frontend.py --fingerprint` | Prints the digest of every build input and the pinned Node version. CI uses it as the cache key. |
| `python scripts/build_frontend.py --outputs` | Prints every path that the build writes. |

`python run_tests.py` and `scripts/e2e` refuse to start when the build is missing or stale. `python prks_app.py` also refuses to serve an unusable build. A distribution holds `frontend/DISTRIBUTION.json` (`backend/runtime/frontend_inventory.py`), the sha256 of every other file. There every file MUST match the inventory, with no file missing or added. A tree without `scripts/build_frontend.py`, such as the runtime image, MUST be a distribution. Any other tree is a source tree: its build stamp MUST exist and match the current sources, so a checkout without a build, a changed checkout or a partial `--island` build stops the server. The build records its final step only after the artifact gate passes. Each message names the build command.

## Classes

| Class | Meaning |
| --- | --- |
| Source input | A person edits it. A build reads it. It is in Git. |
| Build output | `scripts/build_frontend.py` writes it from the source inputs and lockfiles. Git and Docker ignore it. |
| Raw vendor | An upstream file copied by hand, with its source and sha256 in a `VERSION` file. No npm package gives the same file. It is in Git. |
| Release-only output | A release or test build writes it outside the checkout. |

## Build outputs

| Output | Island | Inputs |
| --- | --- | --- |
| `frontend/vue/prks-vue.js`, `frontend/vue/BUILD-MANIFEST.json`, `frontend/vue/THIRD_PARTY_LICENSES.md` | `frontend-app` | `frontend-app/**` (source, `package-lock.json`, Vite configuration, `THIRD_PARTY_LICENSES.md`) |
| `frontend/js/workspace-model.js`, `work-route-projection.js`, `search-query-codec.js`, `tab-leave.js`, `owner-resource.js`, `editor-recovery.js`, `route-model.js`, `video-sites.js`, `sync-reconcile.js`, `note-save.js`, `i18n.js`, `i18n-english.js` | `frontend-app` (`scripts/build-*.mjs`) | TypeScript entries under `frontend-app/src/` |
| `frontend/vendor/dompurify/`, `easymde/`, `katex/`, `codemirror/`, `lucide/`, `citeproc/`, `idb/`, `swagger-ui/`, `barcode-detector/`, `mediabunny/`, `openseadragon/` | `frontend-vendor` | `tools/frontend-vendor/**` |
| `frontend/vendor/cytoscape/` | `research-graph` | `tools/research-graph/**` |
| `frontend/vendor/prks-pdf-viewer/` | `pdf-viewer` (build, then guard) | `tools/pdf-viewer/**`, including `src/` and `patches/` |
| `frontend/vendor/DEPENDENCY-MANIFEST.json` | final step | every island output, `frontend/vendor/csl/`, `frontend/vendor/inter/` |
| `frontend/sw.js` | final step | `frontend/sw.source.js` and the manifest revision |
| `.frontend-build.json` | stamp | the input digest of each island, the Node version, and the sha256 of every output |

`scripts/build_frontend.py` (`ISLANDS`, `FINAL_OUTPUTS`, `build_outputs()`) is the authority for this list. The `.gitignore` and `.dockerignore` blocks named "Frontend build outputs" MUST list exactly the same paths. `tests/test_build_frontend.py` fails when they differ, when Git tracks an output, or when a hand-written input such as a raw vendor file is ignored.

## Source inputs with a generated part

- `frontend/sw.source.js` is the service worker source. Its line `const DEPENDENCY_REVISION = '__PRKS_DEPENDENCY_REVISION__';` is a placeholder. The final step writes `frontend/sw.js` with the first 12 hex digits of the manifest's sha256 in its place. A change to any runtime asset gives a new revision. The new worker then gets new cache names and retires the old shell and static caches. The managed PDF cache and the per-Library cache scoping do not depend on the revision.
- `frontend-app/THIRD_PARTY_LICENSES.md` holds the upstream notices that a person reviews. The `frontend-app` build fills its marked dependency inventory from `frontend-app/package-lock.json` and writes the result to `frontend/vue/THIRD_PARTY_LICENSES.md`. The build never rewrites the source file.
- `frontend-app/src/api/generated/openapi.ts` stays in Git. TypeScript reads it as source. `npm run openapi:check --prefix frontend-app` fails when it differs from `docs/api/openapi.json`.

## Raw vendor files

| Files | Why it is not an npm build |
| --- | --- |
| `frontend/vendor/csl/` | Citation styles and the en-US locale come from the CSL styles and locales repositories at a pinned commit. They have no npm package. |
| `frontend/vendor/inter/` | The npm package changes the CSS and `woff2` file names that `inter.css` refers to. |

`tools/frontend-vendor/README.md` gives the update steps for each raw vendor.

## How the build detects a bad build

The stamp records, for each island, the digest of its inputs, the Node version and the sha256 of each output file. `--check` and the end of every build compare the checkout with the stamp. They fail on:

- a missing stamp, or an island that has no record;
- island inputs or final-step inputs that changed after the build;
- a missing, extra or changed output file;
- a manifest or `frontend/sw.js` that does not match the final step;
- a failed artifact check of `scripts/dependency_gate.py --artifacts` (vendor versions against the lockfiles, manifest hashes, service worker revision, no CDN in the built loaders).

Before an island build starts, the build removes its record from the stamp. A failed or stopped build therefore leaves a stamp that `--check` refuses.

The build compares `git status` before and after. It fails when it changed a file that Git tracks or does not ignore. A build never edits a tracked file.

The same inputs give the same outputs. `.gitattributes` checks out `frontend/`, `frontend-app/` and `tools/` with LF line endings on every OS, so `core.autocrlf` cannot change the inputs.

## Source checks

`scripts/dependency_gate.py --repo` runs in every unit run and needs no build. It checks the npm islands, the lockfiles, the raw vendors, the service worker source (one revision placeholder, caches keyed by the revision), the source loaders (no CDN) and the Vue source contract (Node `engines`, the `index.html` module tag, the worker's precache list).

## CI

`.github/actions/frontend-build` gives a job a checked build:

1. It reads the input digest (`--fingerprint`), the pinned Node version (`--node-version`) and the output paths (`--outputs`). It adds the axe-core file that the accessibility test reads.
2. It restores the cache entry `frontend-build-v1-<digest>`.
3. On a hit it runs `--check`. A restored build that fails the check is replaced by a clean build, with a warning.
4. On a miss it sets up the pinned Node, runs `--clean` and saves the entry.

The digest covers every input, so an entry can only hold the build of the same inputs. `Full E2E Gate` and `E2E Classic Production Distribution Gate` build in one `Frontend build` job beside their plan job. Their browser jobs run only after that job passes, and restore its entry. The `Unit / API / contract tests` job and the `Vue typecheck, test, and build` job use the same action. A pull request that changes no frontend input restores the build that master already made.

The mutation runner (`scripts/ci/mutation_testing.py`) works in a temporary copy of the tracked files. For a target that sets `frontend_build`, it runs the same check as `--check` and then copies the paths of `--outputs`, without the stamp.

Pull request selection treats a change to the build recipe (`scripts/build_frontend.py`, `scripts/dependency_gate.py`), an npm island or the service worker source as a packaging change: the packaged E2E gate runs all of its shards.

## Release-only outputs

`scripts/build_classic_distribution.py` copies the built `frontend/` to a new directory and writes into the copy:

- `js/prks-classic-head.bundle.js` and `js/prks-classic-body.bundle.js`;
- an `index.html` that loads the two bundles;
- a `sw.js` that caches the bundles under a new revision.

The copy goes to `dist/frontend` in the Docker build and to `.tests/classic-distribution` in CI. Both paths are ignored by Git.

## Image and release

The Docker build context holds no build outputs (`.dockerignore`). The `frontend-builder` stage copies Node and npm from the digest-pinned `node-toolchain` image and runs `python scripts/build_frontend.py --clean`. `scripts/build_classic_distribution.py` then refuses a build that fails `--check`, copies the build with the classic script bundles (`docs/classic-script-distribution.md`), or unbundled with `PRKS_CLASSIC_BUNDLES=0`, and writes the file inventory. The runtime stage copies only the result, so the image has no Node or npm.

The release workflow builds the image once and tests it (`docs/releases.md`). It publishes two archives:

- `prks-<version>-source.tar.gz` is `git archive` of the release commit. It holds no build outputs. Building it needs Node.
- `prks-<version>.tar.gz` is the source archive with its `frontend/` replaced by `/app/frontend` of the tested image. It runs without Node.
