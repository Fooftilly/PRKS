# Ordinary frontend vendor pins (DOMPurify, EasyMDE, CodeMirror, Lucide, citeproc-js, idb, Swagger UI, barcode-detector).

Not used at PRKS application runtime. `python scripts/build_frontend.py` runs this island's build in a checkout, in CI and in the Docker builder stage. Its output in `frontend/vendor/` is not in Git. The runtime image has no Node or npm.

```bash
python scripts/build_frontend.py --island frontend-vendor
```

The citation formatter's styles and en-US locale (`frontend/vendor/csl/`)
are raw vendor files in Git, from the Citation Style Language styles and
locales repositories. To update them, replace the files with the upstream
files at a new commit, record that commit and the new hashes in
`csl/VERSION`, then run `python scripts/build_frontend.py` to write the
dependency manifest and the service worker revision.

Inter is also a raw vendor in Git, under `frontend/vendor/inter/` (npm
packaging would alter the CSS/woff2 contract). Update its `VERSION` and
assets by hand, then run `python scripts/build_frontend.py`.

`scarfSettings.enabled: false` in `package.json` stops the install analytics of Swagger UI's `@scarf/scarf` dependency.

The same inputs MUST give the same output bytes (no `fetched:` dates).
