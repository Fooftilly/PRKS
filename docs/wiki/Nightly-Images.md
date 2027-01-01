# Nightly Images

A nightly image is the newest PRKS of the `master` branch as a container image. It is for a person who wants to try a change before its release, without a build.

> **Warning.** A nightly image MUST NOT hold the only copy of a Library. It can change the database in a way that has no road back. Before version 1.0, an image can also refuse the database of the image before it. You then need a new, empty instance. A Library backup can be restored only into a PRKS with the same database schema, so your files may not move with you.

Use a [release](https://github.com/Fooftilly/PRKS/blob/master/docs/releases.md) for a Library that you depend on.

## What you get

PRKS publishes an image only after a night in which all checks on `master` passed. The image passed the same build and tests as a release. There is one for amd64 and one for arm64, and your computer pulls the image for its processor. When `master` did not change, or a check failed, the last image stays.

| Name | What it is |
| --- | --- |
| `ghcr.io/fooftilly/prks:nightly` | The newest nightly image. This name moves. |
| `ghcr.io/fooftilly/prks:nightly-<date>-<commit>` | The image of one night. PRKS deletes it after 14 days, but never the newest one. |

[`nightly.json`](https://fooftilly.github.io/PRKS/nightly.json) names the version, the commit, the digest and the date of the newest image.

The version reads `X.Y.Z.dev<date>+<commit>`. PRKS writes it in its log at each start (`prks_starting`) and in each backup.

## Try it beside your PRKS

This is the safe way. Your own PRKS does not change.

1. Clone PRKS into a second folder, on the commit that `nightly.json` names. The Compose file needs other files of that commit:

   ```sh
   git clone https://github.com/Fooftilly/PRKS.git prks-nightly
   cd prks-nightly
   git checkout <commit>
   ```

   Create its own `.env`, secrets and data folder there ([README](https://github.com/Fooftilly/PRKS/blob/master/README.md), "Docker"). Set another `PRKS_PUBLISH_PORT`.
2. Create `compose.nightly.yml` in it. Take the digest from `nightly.json`:

   ```yaml
   services:
     migrate:
       image: ghcr.io/fooftilly/prks@sha256:<digest>
     web:
       image: ghcr.io/fooftilly/prks@sha256:<digest>
     worker:
       image: ghcr.io/fooftilly/prks@sha256:<digest>
   ```

3. Start it, and set up its owner:

   ```sh
   docker compose -f docker-compose.yml -f compose.nightly.yml pull migrate web worker
   docker compose -f docker-compose.yml -f compose.nightly.yml up --detach --no-build
   ```

4. To see your own files there, restore a backup of your Library into it. This works only while both have the same database schema. PRKS says so when they do not.

## Switch your PRKS to it

1. Back up each Library, and copy the whole instance: [releases, "Upgrade"](https://github.com/Fooftilly/PRKS/blob/master/docs/releases.md#upgrade), steps 1 and 2. Without a backup and that copy, there is no way back.
2. Do step 3 of "Upgrade" with the files of the commit that `nightly.json` names. A nightly image can need a new setting, secret or database role, and then it does not start with the older Compose file.
3. Pin the digest as above and start.

## Go back to a release

The release refuses to start on a database that a nightly image changed. Its message names both schema versions. Nothing is lost, but the release cannot use that database.

- To return to the state before the switch, put the copy of the instance back, as "Upgrade" describes.
- To keep what you added since, stay on nightly images until a release has the same database schema. A Library backup made with a nightly image can be restored only into such a release.

## Check where an image comes from

```sh
gh attestation verify oci://ghcr.io/fooftilly/prks@sha256:<digest> --repo Fooftilly/PRKS
```
