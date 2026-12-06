# Frontend build outputs

This page lists the frontend files in Git that a build writes, the build that writes each one, and the check that keeps it in step with its inputs. Issue #340 owns the plan to move these outputs out of Git after 1.0.

Node and npm are build tools only. A PRKS runtime never runs them, and the Docker runtime image does not contain them.

## Development assets and production build outputs

| | Development assets | Production build outputs |
| --- | --- | --- |
| What | The committed outputs in Git | The same files, built again from the lockfiles in the Docker `frontend-builder` stage |
| Used by | `python prks_app.py --testing`, the test suites, any run from a source checkout | The Docker image and every release |
| Built by | A maintainer or agent, with the island build, before the commit | `scripts/build_frontend.py`, on every image build |
| Rule | Must match a fresh build | Must match the committed outputs byte for byte, or the image build fails |

A change to an island source or lockfile MUST commit the rebuilt outputs in the same pull request.

## Classes

| Class | Meaning |
| --- | --- |
| Source input | A person edits it. A build reads it. It always stays in Git. |
| Committed output | A build writes it from a lockfile and source. It stays in Git so that `python prks_app.py --testing` and the test suites run from a plain checkout. |
| Raw vendor | An upstream file copied by hand, with its source and sha256 in a `VERSION` file. No npm package gives the same file. |
| Release-only output | A release or test build writes it outside the checkout. It is never committed. |

## Source inputs with a generated section

`frontend-app/THIRD_PARTY_LICENSES.md` is a source input. Its upstream notices are reviewed by hand and no build can make them again. The `frontend-app` build reads the file and rewrites only the marked dependency inventory in it from the lockfile. The file MUST stay in Git when #340 removes the committed outputs. The build then copies it to `frontend/vue/THIRD_PARTY_LICENSES.md`, which is a committed output.

## Committed outputs

| Output | Built by | Inputs |
| --- | --- | --- |
| `frontend/vue/prks-vue.js`, `frontend/vue/BUILD-MANIFEST.json`, `frontend/vue/THIRD_PARTY_LICENSES.md` | `npm run build --prefix frontend-app` | `frontend-app/src/**`, `frontend-app/package-lock.json`, Vite configuration, `frontend-app/THIRD_PARTY_LICENSES.md` |
| `frontend/js/workspace-model.js`, `work-route-projection.js`, `search-query-codec.js`, `tab-leave.js`, `owner-resource.js`, `editor-recovery.js`, `route-model.js`, `sync-reconcile.js`, `note-save.js`, `i18n.js` | the same `frontend-app` build (`scripts/build-*.mjs`) | TypeScript entries under `frontend-app/src/` |
| `frontend/vendor/dompurify/`, `easymde/`, `codemirror/`, `lucide/`, `citeproc/`, `idb/`, `swagger-ui/` | `npm run build --prefix tools/frontend-vendor` | `tools/frontend-vendor/package-lock.json` |
| `frontend/vendor/cytoscape/` | `npm run build --prefix tools/research-graph` | `tools/research-graph/package-lock.json` |
| `frontend/vendor/prks-pdf-viewer/` | `npm run build --prefix tools/pdf-viewer`, then `npm run guard --prefix tools/pdf-viewer` | `tools/pdf-viewer/package-lock.json`, `tools/pdf-viewer/src/**`, `tools/pdf-viewer/patches/**` |
| `frontend-app/src/api/generated/openapi.ts` | `npm run openapi:types --prefix frontend-app` | `docs/api/openapi.json`, the `openapi-typescript` pin in `frontend-app/package-lock.json` |
| `frontend/vendor/DEPENDENCY-MANIFEST.json`, the `DEPENDENCY_REVISION` line of `frontend/sw.js` | the four npm island builds, through `scripts/dependency_gate.py` | all files under `frontend/vendor/` and `frontend/vue/`, and the nine `frontend/js/` bridge files in the second row |

After a manifest or lockfile change, `python scripts/build_frontend.py --write --island <island>` runs `npm ci` and the build, keeps the new outputs and runs the dependency gate. It fails when the build changed a file outside that island's declared outputs. `bash scripts/refresh_dependency_artifacts.sh <island>` runs the same command.

## Raw vendor files

| Files | Why it is not an npm build |
| --- | --- |
| `frontend/vendor/csl/` | Citation styles and the en-US locale come from the CSL styles and locales repositories at a pinned commit. They have no npm package. |
| `frontend/vendor/inter/` | The npm package changes the CSS and `woff2` file names that `inter.css` refers to. |

`tools/frontend-vendor/README.md` gives the update steps for each raw vendor.

## Checks

- **Image builds:** `scripts/build_frontend.py` removes the outputs of all four islands, runs `npm ci` and each build, and fails on any missing, extra or changed file. `Deployment validation gate` (required) builds the image for every pull request that changes `frontend/`, `frontend-app/`, `tools/` or the Dockerfile.
- **Pull requests:** `Vue typecheck, test, and build` (required) runs the `frontend-app` build and fails when a committed output differs.
- **OpenAPI types:** `Vue typecheck, test, and build` (required) also runs `npm run openapi:check --prefix frontend-app` and fails when `openapi.ts` differs.
- **Every unit run:** `scripts/dependency_gate.py --repo` checks the vendor versions against the lockfiles, the hashes in `DEPENDENCY-MANIFEST.json` and the service worker revision. It also checks that the Dockerfile's Node image is inside the `frontend-app` `engines` range.

`python scripts/build_frontend.py` runs the same check on a checkout. `--island NAME` limits it to one island.

When the check fails, it puts the previous outputs back. `.gitattributes` checks out `frontend/`, `frontend-app/` and `tools/` with LF line endings on every OS, so `core.autocrlf` cannot change the bytes that the check compares.

## Release-only outputs

`scripts/build_classic_distribution.py` copies `frontend/` to a new directory and writes into the copy:

- `js/prks-classic-head.bundle.js` and `js/prks-classic-body.bundle.js`;
- an `index.html` that loads the two bundles;
- a `sw.js` that caches the bundles under a new revision.

The copy goes to `dist/frontend` in the Docker build and to `.tests/classic-distribution` in CI. Both paths are ignored by Git. These files MUST NOT be committed, and the source `index.html` and `sw.js` stay unchanged.

## Release build

The Dockerfile's `frontend-builder` stage copies Node and npm from a digest-pinned `node` image. It runs `scripts/build_frontend.py`, which needs the npm registry. It then builds the classic script bundles from the fresh files (`docs/classic-script-distribution.md`). The runtime stage copies only the result, so the image has no Node or npm. The release workflow builds that image once, checks that it has no Node or npm, and tests it (`docs/releases.md`).

The release source archive is `git archive` of the release commit. It holds the committed outputs, so a source checkout runs without Node.
