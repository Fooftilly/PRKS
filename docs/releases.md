# Releases

PRKS is self-hosted. A release publishes files that operators install; nothing is deployed to an installation automatically.

## What a release holds

| File | Where | What it is |
| --- | --- | --- |
| Container image | `ghcr.io/fooftilly/prks:<version>`, pinned by digest | The production runtime. Python only: Node and npm are build-time tools. |
| `prks-<version>-source.tar.gz` | GitHub Release | The source of the release commit. |
| `prks-runtime.spdx.json` | GitHub Release | The SPDX JSON SBOM of the image. SPDX JSON is the only SBOM format. |
| `image-digest.txt` | GitHub Release | The image's manifest digest. |
| `SHA256SUMS` | GitHub Release | Checksums of the files the build made. |

The image, the source archive and the SBOM each have a build provenance attestation.

## Install a release

1. Read the release notes. They list each step an upgrade needs.
2. Create the secrets and the data folder as `README.md`, "Docker", describes.
3. Pin the image by digest in an override file, `compose.release.yml`:

   ```yaml
   services:
     migrate:
       image: ghcr.io/fooftilly/prks@sha256:<digest from image-digest.txt>
     web:
       image: ghcr.io/fooftilly/prks@sha256:<digest from image-digest.txt>
     worker:
       image: ghcr.io/fooftilly/prks@sha256:<digest from image-digest.txt>
   ```

4. Pull and start without a local build:

   ```sh
   docker compose -f docker-compose.yml -f compose.release.yml pull migrate web worker
   docker compose -f docker-compose.yml -f compose.release.yml up --detach --no-build
   ```

5. Set up the owner with `prks_app.py admin bootstrap`, as for a source build.

## Upgrade

1. Back up each Library: `prks_app.py admin backup --root /data --library <id> --out <folder>`.
2. Put the new digest in `compose.release.yml` and pull it.
3. Run `docker compose -f docker-compose.yml -f compose.release.yml up --detach --no-build`. The one-shot `migrate` service applies the new schema before web and worker start.
4. If the upgrade fails, stop the stack, pin the previous digest, and restore the backup with `prks_app.py admin restore`.

## Verify a release

```sh
gh attestation verify oci://ghcr.io/fooftilly/prks@<digest> --repo Fooftilly/PRKS
gh release download v<version> --repo Fooftilly/PRKS
sha256sum --check --ignore-missing SHA256SUMS
gh attestation verify prks-runtime.spdx.json --repo Fooftilly/PRKS
gh attestation verify prks-<version>-source.tar.gz --repo Fooftilly/PRKS
```

## Make a release (maintainer)

The `Release` workflow (`.github/workflows/release.yml`) builds a candidate once and publishes those same bytes. It never rebuilds after the tests.

1. Merge a pull request that sets `PRKS_VERSION` in `backend/version.py` and adds a `## <version>` section to `CHANGELOG.md`. Use `X.Y.Z`, or `X.Y.ZrcN` for a release candidate, which is published as a prerelease.
2. Run the workflow on `master` with `sha` set to master's head and the same `version`. Every job uses the commit the run started on; `sha` MUST name that commit. Leave `publish` unset for a dry run.
3. The workflow then:
   - refuses a commit that is not master's head, a version that `backend/version.py` does not declare, a version without a changelog section, and a tag that exists;
   - runs every gate that master CI runs on exactly that commit;
   - builds the image and the source archive once and records their checksums and the image digests;
   - loads that image and tests it: no Node or npm, the runtime smoke with a backup and restore round trip, the Compose acceptance (migrations, restarts, stale copies, a recreated volume) and an upgrade from the latest published release;
   - generates the SBOM from the image archive. A Grype scan of it is advisory and cannot block the release.
4. With `publish` set, a job checks that the `release` environment requires the maintainer's review. The publish job then waits for that review. It verifies every file against the build's checksums, pushes the image by digest and checks the registry's digest, attests the image, the source archive and the SBOM, and creates the tag and the GitHub Release.
5. A last job pulls the image by digest, verifies its attestation, runs the runtime smoke on it, and checks the published files against the checksums and their attestations.

A pull request that changes the release path rehearses the build, the tests, the SBOM and the notes. It never publishes.

One-time setup before the first publish:

- Create the `release` environment with the maintainer as required reviewer, limited to the `master` branch.
- After the first push, make the `prks` package on GitHub Container Registry public.
