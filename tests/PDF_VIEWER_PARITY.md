# PDF viewer parity

Reference for the PRKS headless PDF viewer. The baseline is the last pre-headless customized snippet viewer. Architecture stays:

```text
PRKS app → PrksPdfViewer adapter → PRKS React shell → EmbedPDF 3.x headless plugins → PDFium engine (worker)
```

Do not return to `@embedpdf/snippet`. Do not replace EmbedPDF in this contract.

Classification:

- `KEEP` is retained user workflow. Coverage must name an explicit parity marker.
- `INTENTIONALLY_REMOVED` is snippet or generic EmbedPDF chrome we do not want.
- `PRKS_REPLACEMENT` is the same job done by a first-party PRKS control.

Coverage tokens use a prefix and a slug. KEEP coverage cannot be empty or `—`.

```text
browser:slug       data-parity="slug" in tests/browser/pdf_viewer.html, which pointer_capture.py opens
playwright:slug    # parity: slug in tests/browser/pointer_capture.py
python:slug        # parity: slug in tests/test_*.py
e2e:slug           # parity: slug in tests/e2e/test_*.py
manual:slug        [manual:slug] in tests/PDF_VIEWER_MANUAL.md
```

Comma-separated tokens are allowed. Future viewer changes that keep, drop, or replace behavior must update this table in the same change.

## Matrix

| Capability | Classification | Coverage |
|---|---|---|
| PDF rendering | KEEP | browser:pdf-render |
| Continuous vertical scrolling | KEEP | browser:large-pdf-scroll |
| Fit-width default | KEEP | browser:fit-width-default |
| Zoom in/out | KEEP | browser:zoom-controls |
| Pointer and text-selection mode | KEEP | browser:pointer-mode |
| Pan mode | KEEP | browser:pan-mode |
| Highlight | KEEP | browser:highlight-committed, browser:markup-highlight-equal, browser:markup-colors |
| Underline | KEEP | browser:underline-committed, browser:markup-underline-equal, browser:markup-colors |
| Undo | KEEP | browser:undo-redo |
| Redo | KEEP | browser:undo-redo |
| Selected-text Copy | KEEP | manual:copy-selected-text |
| Existing embedded annotation rendering | KEEP | manual:embedded-annotations |
| Annotation selection | KEEP | browser:annotation-select-menu |
| Annotation deletion | KEEP | browser:annotation-delete, browser:annotation-action-locks |
| Annotation sidebar | KEEP | manual:annotation-sidebar |
| Annotation comment editing | KEEP | browser:annotation-edit-comment, manual:annotation-comment, browser:annotation-action-locks |
| `[[pdf:id]]` | KEEP | python:pdf-wiki-link |
| Jump to annotation | KEEP | browser:jump-to-annotation |
| Last-page memory | KEEP | manual:last-page-memory |
| Save modified PDF | KEEP | browser:save-copy |
| Annotation metadata persistence | KEEP | browser:annotation-delete-reload, manual:annotation-persistence |
| Save confirmation | KEEP | manual:save-confirm |
| Coarse-pointer selection lifecycle | KEEP | playwright:selection-outside-release, playwright:pan-outside-release, playwright:no-native-drag, manual:touch-selection |
| Word snapping on coarse pointer | KEEP | e2e:touch-word-snap, python:touch-selection-api-probe |
| Selection adjustment handles | KEEP | browser:selection-handles, manual:selection-handles, manual:touch-selection |
| Zoom percentage control | KEEP | browser:zoom-menu, manual:zoom-menu |
| Fit width and fit page | KEEP | browser:zoom-menu, manual:fit-commands |
| Page color | PRKS_REPLACEMENT | manual:page-color |
| Way back after a jump | PRKS_REPLACEMENT | manual:way-back |
| Responsive toolbar | KEEP | browser:responsive-toolbar, e2e:phone-toolbar, manual:responsive-toolbar |
| Selection release outside the page | KEEP | playwright:selection-outside-release, browser:selection-in-page |
| Pan release outside the viewport | KEEP | playwright:pan-outside-release |
| Native page ghost-drag suppressed | KEEP | browser:no-native-drag, playwright:no-native-drag |
| Ctrl/Cmd+wheel zoom | KEEP | browser:wheel-zoom |
| Generic EmbedPDF search UI | INTENTIONALLY_REMOVED | — |
| Document outline | PRKS_REPLACEMENT | python:pdf-outline-model, manual:outline-panel |
| Page labels | PRKS_REPLACEMENT | python:pdf-page-label-rules, manual:page-labels |
| Viewer thumbnail/sidebar panel | INTENTIONALLY_REMOVED | — |
| Generic EmbedPDF comments panel | INTENTIONALLY_REMOVED | — |
| Annotation style picker | INTENTIONALLY_REMOVED | — |
| Links UI | INTENTIONALLY_REMOVED | — |
| Strikeout | INTENTIONALLY_REMOVED | — |
| Squiggly | INTENTIONALLY_REMOVED | — |
| Stamps | INTENTIONALLY_REMOVED | — |
| Free text | INTENTIONALLY_REMOVED | — |
| Ink/drawing | INTENTIONALLY_REMOVED | — |
| Shapes | INTENTIONALLY_REMOVED | — |
| Forms | INTENTIONALLY_REMOVED | — |
| Redaction | INTENTIONALLY_REMOVED | — |
| Generic document menu | INTENTIONALLY_REMOVED | — |
| Open/close document commands | INTENTIONALLY_REMOVED | — |
| Print | INTENTIONALLY_REMOVED | — |
| Generic export UI | INTENTIONALLY_REMOVED | — |
| Fullscreen | INTENTIONALLY_REMOVED | — |
| Generic annotation mode tabs | INTENTIONALLY_REMOVED | — |
| Rotate | INTENTIONALLY_REMOVED | — |
| Spread / two-page layout | INTENTIONALLY_REMOVED | — |
| Ctrl/Cmd+F in-document search | PRKS_REPLACEMENT | python:pdf-document-search |
| Generic EmbedPDF zoom UI | INTENTIONALLY_REMOVED | — |

Zoom presets and Fit width/page live in the first-party toolbar. `PrksPdfViewerHandle` keeps `zoomIn`, `zoomOut`, `fitWidth`, and `fitPage`. It does not expose `requestZoom`.

In-document search is a PRKS find bar on the current viewer. The generic EmbedPDF search chrome stays removed. The search plugin highlights matches and moves next and previous. Opening or closing the bar does not create another viewer.

## Rotate and Spread

Rotate and Spread are `INTENTIONALLY_REMOVED`. Neither plugin is registered. The app never calls them. PRKS reads papers in a continuous vertical fit-width flow. Restoring snippet chrome without that workflow would be feature expansion.

## Word snapping and handles

The stage of EmbedPDF 3.x draws selection handles. The viewer mounts `SelectionHandles` in the stage overlay. PRKS does not change the selection range itself: no PRKS code calls a selection mutation API.

A long press selects one whole word. An E2E test emulates touch input and highlights the word it selected. A handle drag moves the selection end by characters, not by words. That is EmbedPDF behaviour; PRKS does not change it. A real touch device was not used.

Do not restore `prks-selection-touch.js` or store actions. Do not patch the selection plugin. The coarse-pointer start/end/popup/Highlight lifecycle remains `KEEP`.

## Persistence

Deletion is a normal committed annotation mutation:

```text
deleteAnnotation()
→ committed delete
→ existing persistence queue
→ saveCopy()
→ POST PDF
→ getAnnotations()
→ POST metadata
→ each POST answers only after its commit
```

There is no metadata-only delete path and no new backend PDF endpoint.
