# Changelog

Each released version has a section headed `## <version>`. The release workflow publishes the section of its version as the release notes and refuses a version without one. Write each entry for the person who runs PRKS: what changed for them, and any step an upgrade needs.

## Unreleased

- `prks_app.py admin check-consistency` reports search and research index rows that do not match the Library, and stored files that are missing. It reads only, writes no file and repairs nothing. With `--library` it checks that Library without the stored files.
- A PDF can show the page numbers printed on its pages. PRKS reads the page labels a PDF already has, lets you set numbering ranges (Roman front matter, a body that starts at 1, prefixed appendices, single labelled pages) and writes them into the stored PDF, so other PDF readers show them too. The uploaded file is kept unchanged. A database made before this version must be recreated (`python prks_app.py --testing --reset-db` for a testing instance).
- PRKS releases are built once, tested as built, and published only after the maintainer approves. Each release has a container image for amd64 and arm64 on GitHub Container Registry, an SPDX SBOM of each and provenance attestations. One tag and one digest serve both: each computer pulls the image for its processor.
- After a night in which all checks passed, the newest PRKS is published as the image `ghcr.io/fooftilly/prks:nightly`. It is for trying a change before its release. Read [Nightly Images](docs/wiki/Nightly-Images.md) first: there is no way back without a copy that you made before.
- PRKS logs its version at each start.
- A Git checkout no longer contains the built frontend. Run `python scripts/build_frontend.py` (Node 24 and npm) once after a clone and again after a pull, before `prks_app.py` or the tests. Each release also publishes `prks-<version>.tar.gz`, a source distribution with the built frontend that runs without Node.
