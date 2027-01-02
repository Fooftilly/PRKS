# Releases

PRKS is self-hosted. A release publishes files that operators install; nothing is deployed to an installation automatically.

## What a release holds

| File | Where | What it is |
| --- | --- | --- |
| Container image | `ghcr.io/fooftilly/prks:<version>`, pinned by digest | The production runtime, for amd64 and arm64. The tag and the digest name a list (OCI index) of both images, and each computer pulls the image for its processor. Python only: Node and npm are build-time tools. |
| `prks-<version>-source.tar.gz` | GitHub Release | The source of the release commit. It holds no built frontend: building it needs Node 24 (`python scripts/build_frontend.py`). |
| `prks-<version>.tar.gz` | GitHub Release | The runnable source distribution: the source archive with its `frontend/` replaced by the built frontend of the tested images. It runs from source without Node. |
| `prks-runtime-amd64.spdx.json`, `prks-runtime-arm64.spdx.json` | GitHub Release | The SPDX JSON SBOM of each image. SPDX JSON is the only SBOM format. |
| `image-digest.txt` | GitHub Release | The digest of the list. It is the same for every computer. The release notes also give the digest of each image. |
| `SHA256SUMS` | GitHub Release | Checksums of the other five release files. |

The list, both images, both archives and both SBOMs each have a build provenance attestation.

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

To forward security events, also pin `admin-events` to the same digest in
`compose.log-forwarding.yml` and give that file last (`docs/security-events.md`, "Forwarding").
Every later `docker compose` command for the stack, in an upgrade and in a
rollback too, MUST then use the same three files in that order, and a pull
MUST name `admin-events` as well:

```sh
docker compose -f docker-compose.yml -f compose.release.yml -f compose.log-forwarding.yml pull migrate web worker admin-events
docker compose -f docker-compose.yml -f compose.release.yml -f compose.log-forwarding.yml up --detach --no-build
```

A command without the forwarding file recreates `migrate`, `web` and
`worker` without the syslog driver, and forwarding stops.

## Upgrade

An upgrade migrates the database. Pinning the previous digest again is not a rollback: the old release cannot read the migrated database.

1. Back up each Library while the stack runs: `prks_app.py admin backup --root /data --library <id> --out <folder>`. A Library backup recovers content only, never the instance: it holds no accounts, credentials, Library memberships, instance settings or secrets.
2. Prepare the rollback: stop the stack with `docker compose -f docker-compose.yml -f compose.release.yml stop`, with `-f compose.log-forwarding.yml` last when forwarding, then copy the database's data directory and the data root at the same moment. Also keep the release's own Compose files, `.env` and `secrets/`: a release can change the services, the secrets they read and the database roles. To roll back, stop the stack, put the database copy, the data root copy and that release's Compose files, `.env` and `secrets/` back together, pin the previous digest (in `compose.log-forwarding.yml` too, when forwarding) and start with the same files as before. This restores the whole instance: accounts, credentials, Library memberships, instance settings and every Library.
3. Put the new digest in `compose.release.yml`, and in `compose.log-forwarding.yml` when forwarding, and pull it (with `admin-events` when forwarding). Take the new release's `docker-compose.yml` and compare its `.env.example` with your `.env`. Create every secret file the new release needs before the first start (`README.md`, "Docker"). The release that splits the database roles also needs the one-time role split on an existing volume (`README.md`, "Volumes created before the role split"): it starts only `db`, and step 4 then starts the rest from the pinned digest.
4. Run `docker compose -f docker-compose.yml -f compose.release.yml up --detach --no-build`, with `-f compose.log-forwarding.yml` last when forwarding. The one-shot `migrate` service applies the new schema, as the schema owner, before web and worker start.
5. If the upgrade fails, roll back with the copy from step 2. Never start the previous release against the migrated database, or with the new release's Compose files and secrets.

If the offline copy is lost, recover the content: start the previous release as a fresh instance with a new database volume and its own new data root, set up the owner with `admin bootstrap`, and restore each backup into a Library there with `prks_app.py admin restore --root <new data root> --library <new library id> --archive <file> --owner <login>`. Then create the other accounts again and grant their Library access. Never restore into the old database on this data root.

## Verify a release

```sh
gh attestation verify oci://ghcr.io/fooftilly/prks@<digest> --repo Fooftilly/PRKS
gh release download v<version> --repo Fooftilly/PRKS
sha256sum --check --strict SHA256SUMS
gh attestation verify prks-runtime-amd64.spdx.json --repo Fooftilly/PRKS
gh attestation verify prks-runtime-arm64.spdx.json --repo Fooftilly/PRKS
gh attestation verify prks-<version>-source.tar.gz --repo Fooftilly/PRKS
gh attestation verify prks-<version>.tar.gz --repo Fooftilly/PRKS
```

## Make a release (maintainer)

The `Release` workflow (`.github/workflows/release.yml`) builds a candidate once for each processor, each on a machine of its kind, and publishes those same bytes. The jobs that build, test and combine the images are in `.github/workflows/image.yml`, which the nightly image uses too. It never rebuilds after the tests. When one processor fails, nothing is published.

1. Merge a pull request that sets `PRKS_VERSION` in `backend/version.py` and adds a `## <version>` section to `CHANGELOG.md`. Use `X.Y.Z`, or `X.Y.ZrcN` for a release candidate, which is published as a prerelease.
2. Run the workflow on `master` with `sha` set to master's head and the same `version`. Every job uses the commit the run started on; `sha` MUST name that commit. Leave `publish` unset for a dry run.
3. The workflow then:
   - refuses a commit that is not master's head, a version that `backend/version.py` does not declare, a version without a changelog section, and a tag that exists;
   - runs every gate that master CI runs on exactly that commit;
   - builds each image once, and records the checksums and the image digests. It makes the two archives once: the runnable archive gets the `/app/frontend` of the amd64 image;
   - loads each image on a machine of its kind and tests it: no Node or npm, the runnable archive equal to the source archive outside `frontend/` and to the image's built frontend inside it (so both images hold the same frontend), that frontend matching its file inventory, the runtime smoke with the frontend licence notices and a backup and restore round trip, the Compose acceptance (migrations, restarts, stale copies, a recreated volume) and an upgrade from the latest published release, if that release has an image for the processor;
   - generates an SBOM from each image archive. A Grype scan of it is advisory and cannot block the release;
   - combines both tested images and their list into one file, after every test passed. It refuses an image with another digest or changed content, an image for another processor, and images of two commits. It copies the result into a folder with the command of the publish job and compares the digest.
4. With `publish` set, a job checks the `release` environment: the maintainer is the only required reviewer, self-review is allowed, and only the `master` branch may deploy. The publish job then waits for that review. It verifies every file against the recorded checksums. It refuses a list that does not name exactly the tested images, and an image tag that exists with another digest. It pushes both images by digest and then the list, which alone gets the tag, and checks the three digests in the registry. It attests the list, both images, both archives and both SBOMs, writes `SHA256SUMS` for the published files, and creates the tag and the GitHub Release.
5. A last job runs on a machine of each kind. It pulls by the digest of the list, verifies the attestations of the list and of the image, and runs the runtime smoke. It also checks that the release holds exactly the published files, that `SHA256SUMS` covers each of them, that `image-digest.txt` names the list, and the attestations.

A pull request that changes the release path rehearses the build, the tests, the SBOMs, the list and the notes on both processors. It never publishes.

One-time setup before the first publish:

- Create the `release` environment (**Settings → Environments → New environment**, name `release`) with exactly these settings. The approval job refuses to publish unless the reviewer and branch settings match.
  - **Required reviewers**: the maintainer (`Fooftilly`) only. **Prevent self-review**: off.
  - **Deployment branches and tags**: **Selected branches and tags**, with one branch rule, `master`.
  - **Wait timer**: off. **Allow administrators to bypass configured protection rules**: off, so every publish has an approval record.
  - No environment secrets or variables. The publish job uses only the workflow token.
- After the first push, make the `prks` package on GitHub Container Registry public.

## Nightly images

[Nightly Images](wiki/Nightly-Images.md) is the page for users. `.github/workflows/nightly.yml` is the last job of `master-ci.yml`. It runs only when that night's checks passed.

1. A job without write rights decides (`scripts/release/nightly.py plan`). The night job gives it the commit on which every gate passed. Without this commit, for example in a manual run, it reads the newest run of each gate on exactly this commit. It also reads the versions of the package. It refuses a commit that a gate did not pass. It builds nothing when this commit has a nightly image. When it refuses, nothing is published or deleted.
2. `image.yml` builds, tests and combines both images, as for a release. It makes no archives and no notes. The build writes the version `X.Y.Z.dev<date>+<commit>` into `backend/version.py`, and the tests compare the version of the image with it.
3. The publish job attests the list and both images. It pushes the list under `nightly-<date>-<commit>` and compares its digest. Then it moves `nightly` to it. It refuses each tag of another form, so it cannot write the tag of a release. It also refuses a commit older than the one that `nightly` is on, for example when a person runs an old workflow run again. No person approves this: an image gets here only from `master` and only after all gates.
4. It deletes the nightly lists older than 14 days and the images that only they name. The list with the tag `nightly` and the list of this commit stay at any age. A version with a tag of another form, and each version that it names, stays.

The CI statistics site has `nightly.json`. The `site` job of `ci-stats.yml` writes it each morning from the package.

Run the workflow by hand on `master` with `publish` unset to see what a night would publish and delete. It then builds and tests, and changes nothing. A pull request that changes the workflow builds and tests too.
