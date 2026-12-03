# Frontend build outputs

This page lists the frontend files in Git that a build writes, the build that writes each one, and the check that keeps it in step with its inputs. Issue #340 owns the plan to move these outputs out of Git.

Node and npm are build tools only. A PRKS runtime, including the Docker image, never runs them.

## Classes

| Class | Meaning |
| --- | --- |
| Source input | A person edits it. A build reads it. |
| Committed output | A build writes it from a lockfile and source. It stays in Git so that `python prks_app.py --testing` and the test suites run from a plain checkout. |
| Raw vendor | An upstream file copied by hand, with its source and sha256 in a `VERSION` file. No npm package gives the same file. |

## Committed outputs

| Output | Built by | Inputs |
| --- | --- | --- |
| `frontend/vue/prks-vue.js`, `frontend/vue/BUILD-MANIFEST.json`, `frontend/vue/THIRD_PARTY_LICENSES.md`, `frontend-app/THIRD_PARTY_LICENSES.md` | `npm run build --prefix frontend-app` | `frontend-app/src/**`, `frontend-app/package-lock.json`, Vite configuration |
| `frontend/js/workspace-model.js`, `work-route-projection.js`, `search-query-codec.js`, `tab-leave.js`, `owner-resource.js`, `editor-recovery.js`, `route-model.js`, `sync-reconcile.js` | the same `frontend-app` build (`scripts/build-*.mjs`) | TypeScript entries under `frontend-app/src/` |
| `frontend/vendor/dompurify/`, `easymde/`, `codemirror/`, `lucide/`, `citeproc/`, `swagger-ui/` | `npm run build --prefix tools/frontend-vendor` | `tools/frontend-vendor/package-lock.json` |
| `frontend/vendor/cytoscape/` | `npm run build --prefix tools/research-graph` | `tools/research-graph/package-lock.json` |
| `frontend/vendor/prks-pdf-viewer/` | `npm run build --prefix tools/pdf-viewer`, then `npm run guard` | `tools/pdf-viewer/package-lock.json`, `tools/pdf-viewer/src/**`, `tools/pdf-viewer/patches/**` |
| `frontend/vendor/DEPENDENCY-MANIFEST.json`, the `DEPENDENCY_REVISION` line of `frontend/sw.js` | every build above, through `scripts/dependency_gate.py` | all files under `frontend/vendor/` and `frontend/vue/` |

`bash scripts/refresh_dependency_artifacts.sh <island>` runs `npm ci`, the build and the dependency gate for one island.

## Raw vendor files

| Files | Why it is not an npm build |
| --- | --- |
| `frontend/vendor/csl/` | Citation styles and the en-US locale come from the CSL styles and locales repositories at a pinned commit. They have no npm package. |
| `frontend/vendor/inter/` | The npm package changes the CSS and `woff2` file names that `inter.css` refers to. |
| `frontend/vendor/idb/` | The UMD file of `idb` 8.0.3. Dependabot does not watch it. |

`tools/frontend-vendor/README.md` gives the update steps for each raw vendor.

## Checks

- **Pull requests:** `Vue typecheck, test, and build` (required) runs the `frontend-app` build and fails when a committed output differs.
- **Every unit run:** `scripts/dependency_gate.py --repo` checks the vendor versions against the lockfiles, the hashes in `DEPENDENCY-MANIFEST.json` and the service worker revision.
- **No CI job rebuilds `tools/frontend-vendor`, `tools/research-graph` or `tools/pdf-viewer`.** The dependency gate checks their recorded versions and hashes, not a rebuild. On 2026-12-03 all three islands and `frontend-app` rebuilt from their lockfiles with no change to any committed file (Node 22.23).

## Release build

The Dockerfile's `frontend-builder` stage reads the committed `frontend/` tree. It builds the classic script bundles with Python only (`docs/classic-script-distribution.md`). The runtime stage copies the result. The release workflow builds that image once and tests it (`docs/releases.md`).
