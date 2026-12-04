# Ordinary frontend vendor pins (DOMPurify, EasyMDE, CodeMirror, Lucide, citeproc-js, idb, Swagger UI).

Not used at PRKS application runtime. The Docker builder stage runs this build through `scripts/build_frontend.py`. The runtime image has no Node or npm.

```bash
cd tools/frontend-vendor
npm ci
npm run build
```

The citation formatter's styles and en-US locale (`frontend/vendor/csl/`)
are raw vendor files from the Citation Style Language styles and locales
repositories. To update them, replace the files with the upstream files at
a new commit, record that commit and the new hashes in `csl/VERSION`, then
run `python scripts/dependency_gate.py --write-manifest`.

Inter remains an explicitly managed raw vendor under `frontend/vendor/inter/`
(npm packaging would alter the CSS/woff2 contract). Rebuild Inter by updating
its `VERSION` + assets manually, then:

```bash
python scripts/dependency_gate.py --write-manifest
```

`scarfSettings.enabled: false` in `package.json` stops the install analytics of Swagger UI's `@scarf/scarf` dependency.

`npm ci` + `npm run build` with unchanged inputs must leave a clean git tree
for the files this island owns (no `fetched:` dates).
