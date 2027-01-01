# Third-party notices

The root [LICENSE](LICENSE) covers PRKS-authored code and documentation; it
does not supersede licenses held by upstream authors of dependencies, bundled
assets or other separately licensed files. Preserve the original notices in
redistributions and regenerated bundles. Version and file inventories are
tracked in [frontend/vendor/DEPENDENCY-MANIFEST.json](frontend/vendor/DEPENDENCY-MANIFEST.json)
and [dependency-inventory.json](dependency-inventory.json).

## Shipped frontend vendors

| Component | Notice file included with PRKS |
| --- | --- |
| citeproc-js | [CPAL-1.0 or AGPL-3.0-or-later notice](frontend/vendor/citeproc/LICENSE); PRKS uses it under the AGPL option |
| Citation Style Language styles (APA, Chicago, MLA, Harvard, IEEE, Vancouver) and en-US locale | [CC BY-SA 3.0 notice](frontend/vendor/csl/LICENSE) (files shipped unmodified) |
| CodeMirror 5 | [MIT license](frontend/vendor/codemirror/LICENSE) |
| Cytoscape.js | [MIT license](frontend/vendor/cytoscape/LICENSE) |
| DOMPurify | [Apache 2.0 license copy](frontend/vendor/dompurify/LICENSE) (upstream offers alternative licensing) |
| EasyMDE | [MIT license](frontend/vendor/easymde/LICENSE) |
| idb | [ISC license](frontend/vendor/idb/LICENSE) |
| barcode-detector | [MIT license](frontend/vendor/barcode-detector/LICENSE); it includes zxing-wasm ([MIT license](frontend/vendor/barcode-detector/LICENSE-zxing-wasm)) and ZXing-C++ ([Apache License 2.0](frontend/vendor/barcode-detector/LICENSE-zxing-cpp)) |
| Inter typeface | [SIL Open Font License 1.1](frontend/vendor/inter/LICENSE) |
| KaTeX | [MIT license](frontend/vendor/katex/LICENSE) |
| Lucide icons | [ISC license](frontend/vendor/lucide/LICENSE) |
| Mediabunny | [Mozilla Public License 2.0](frontend/vendor/mediabunny/LICENSE) (unmodified; its [source](https://github.com/Vanilagy/mediabunny)) |
| OpenSeadragon | [BSD 3-Clause license](frontend/vendor/openseadragon/LICENSE) |
| Swagger UI | [Apache 2.0 license](frontend/vendor/swagger-ui/LICENSE), [NOTICE](frontend/vendor/swagger-ui/NOTICE) and the [notices of its bundled components](frontend/vendor/swagger-ui/swagger-ui-bundle.js.LICENSE.txt) |

The PRKS PDF viewer includes several upstream components, including EmbedPDF,
React, React DOM and PDFium. See its [dependency list](frontend/vendor/prks-pdf-viewer/THIRD_PARTY.md)
and [individual upstream license files](frontend/vendor/prks-pdf-viewer/LICENSES).
In particular, the [PDFium WASM engine's upstream license](frontend/vendor/prks-pdf-viewer/LICENSES/pdfium-runtime-LICENSE)
contains PDFium's original BSD-style copyright and redistribution conditions
plus the Apache-2.0 terms covering parts of PDFium. The separate
`embedpdf-engine-runtime-wasm32-LICENSE` and `embedpdf-engine-runtime-wasm32-NOTICE.md`
files are the Apache-2.0 license and notice of the npm package that ships the
WASM engine, **not** a license for PDFium's native code. All notices are
preserved. The engine derives from [upstream PDFium](https://pdfium.googlesource.com/pdfium/),
as shipped by the `@embedpdf/engine-runtime-wasm32` package.
Generated JavaScript and WebAssembly are not relicensed by the PRKS root license.

## Bundled data

| Data | Source and notice |
| --- | --- |
| Breached password list (`backend/domain/identity/common_passwords.txt.gz`) | Entries of 15 or more characters from the xato.net 10 million password list in [SecLists](https://github.com/danielmiessler/SecLists), case-folded; [MIT license](backend/domain/identity/common_passwords.LICENSE). Built by `scripts/build_common_passwords.py` |

## Packages installed separately

Runtime Python dependencies are pinned in [requirements.txt](requirements.txt):
PyMuPDF, Pillow, pi-heif, pydantic, psycopg, psycopg-binary, psycopg-pool, argon2-cffi and uvicorn.
They remain subject to their upstream licenses.
The reviewed license of every installed package, transitive ones included, is
in [requirements-licenses.json](requirements-licenses.json).
**PyMuPDF** is distributed under an AGPL option or commercial license; the
PRKS root license is not a commercial PyMuPDF license. Its wheel also holds the
PyMuPDF4LLM code and ONNX layout models. Each model is byte-identical to a
file committed in Artifex's AGPL-3.0 repositories, which hold no file-level
exception.

PostgreSQL and identity runtime components added for the #630 deployment:

| Installed package | Upstream package license and notice |
| --- | --- |
| `psycopg` | LGPL-3.0-only ([upstream license](https://github.com/psycopg/psycopg/blob/master/LICENSE.txt)) |
| `psycopg-binary` | LGPL-3.0-only for Psycopg's code ([package metadata](https://pypi.org/project/psycopg-binary/3.3.11/)); its self-contained binary wheels also bundle native libraries such as `libpq`, which retain their own license and notice requirements |
| `psycopg-pool` | LGPL-3.0-only ([package metadata](https://pypi.org/project/psycopg-pool/3.3.4/)) |
| `argon2-cffi` | MIT ([package metadata](https://pypi.org/project/argon2-cffi/25.1.0/)) |
| `uvicorn` | BSD-3-Clause ([package metadata](https://pypi.org/project/uvicorn/0.58.0/)); installs `h11` (MIT) and `click` (BSD-3-Clause) |

These are package-level notices, not a relicensing of bundled `libpq`,
cryptographic libraries, or transitive Python dependencies. Preserve all
licenses and copyright notices distributed with the installed wheel/native
libraries when redistributing the production image. A notice alone does **not**
fulfill the [LGPL-3.0](https://www.gnu.org/licenses/lgpl-3.0.html) obligations:
before conveying an image with LGPL-covered Psycopg components, ensure that
recipients receive the applicable license and copyright notices, access to the
Corresponding Source for the covered libraries (including modifications, if
any), and the ability to replace or relink the LGPL-covered components where
the license requires it. Check the licenses bundled with each installed wheel
and native library and the applicable LGPL/GPL conveyance conditions when
preparing redistributable images.

The shipped Vue browser bundle `frontend/vue/prks-vue.js` has accompanying [upstream license notices](frontend/vue/THIRD_PARTY_LICENSES.md), including copyright texts for Vue, TanStack Query, VueUse and Floating UI and full Apache-2.0 terms for the Atlassian drag-and-drop packages. Its [version-controlled source notices](frontend-app/THIRD_PARTY_LICENSES.md) are copied into `frontend/vue/` after each Vite build.

The Vue frontend, build tools, and PDF viewer source use dependencies declared
in their respective `package.json` and lock files under `frontend-app/`,
`tools/pdf-viewer/`, `tools/frontend-vendor/`, and `tools/research-graph/`.
Preserve any additional upstream license and copyright notices for every
actually distributed component, including transitive dependencies.

Do not remove or replace upstream notices while updating dependencies; consult
[Dependencies and Vendoring](docs/wiki/Dependencies-and-Vendoring.md) before
changing the shipped assets.

## Content and branding

User-provided PDFs, notes, images, bibliographic records and backups are not
licensed under PRKS's software license merely by being stored or processed in
PRKS. Distinct asset or branding rights, if applicable, remain with their
respective owners.
