# PRKS PDF viewer

Node island for `frontend/vendor/prks-pdf-viewer/`. `python scripts/build_frontend.py` builds these files in a checkout, in CI and in the Docker builder stage. Git does not hold them. The runtime image has no Node or npm.

Rebuild:

```bash
python scripts/build_frontend.py --island pdf-viewer
```

Pins EmbedPDF **3.6.0** (`@embedpdf/react` and `@embedpdf/engine`, one exact version) and React **19.3.1** / React DOM **19.3.1**. React exists only inside the generated bundle.

The build copies the engine files from `node_modules` into the output folder: `embedpdf.wasm`, `embedpdf-worker.js` and `encoder-worker.js`. `src/plugins.ts` names each of them, so the engine never falls back to a CDN. `defaultFallbackFonts` is `false`: the reader does not load the Hebrew and Arabic fallback fonts at start. esbuild splits the code the engine loads on demand into `chunks/`. `BUILD-MANIFEST.json` lists every chunk with its SHA-256. The service worker reads that list when it caches `prks-pdf-viewer.js` and caches every engine file and chunk, so a document opened offline later finds the parts it needs. A part that fails does not stop the fill. Each viewer opened online in a page that a service worker controls asks the worker to fill again, until one pass caches every part. Until such a pass, a document opened offline can miss a part.

The viewer applies no patches to EmbedPDF and runs no install scripts. Do not add `@embedpdf/snippet`. Do not fork the EmbedPDF repository.

PRKS stores annotations in its own object shape. `src/annotation-model.ts` maps that shape to and from the engine records. It holds no state. The server, the sync rules and the adoption classifier read only the PRKS shape.

`createAnnotation` loads a stored annotation with `annotation.import(bundle, { history: false })`. Undo MUST NOT take back what PRKS loaded: an undone load reaches the host as a user delete. The import also writes the stored author, dates and `/NM`; a missing author or date stays missing. A later write for the same id waits for its import. Text markup, notes, free text, squares, circles, lines, polygons, polylines, ink and carets load. A stamp does not: EmbedPDF needs its drawing, and PRKS stores none, so `createAnnotation` rejects it. `canLoadAnnotation` tells the host so before it writes. A reconcile leaves such an annotation stored and listed, counts it in `stats.unshowable`, and goes on: it does not lock markup or keep other annotations out of the managed PDF. A stamp that is already in the PDF bytes, such as one PRKS adopted, keeps its drawing: the reader loads it with the PDF and exports it unchanged. PRKS's own updates and deletes (inside a programmatic bracket) go through `src/sync-plugin.ts`: it stages them on the document's change queue with `history: false`, the option EmbedPDF documents for changes that are not the reader's action. Undo therefore takes back only the reader's own steps, and the engine skips the part of a step that PRKS changed since. The reader's own edits through the handle, such as a comment save, use the annotation plugin's `update` and `delete` and are undo steps. `saveCopy` writes each PRKS id as `/NM` into a copy of the document, not into the open one, so the names never become an undo step. EmbedPDF reports an annotation that undo or redo brings back only as a page read (`onResynced`). The viewer reports it as a user create under a new id, because PRKS never takes a deleted id again.

The viewer reports every annotation change the engine commits to the host, except the writes of a reconcile (between `beginProgrammaticAnnotationMutation` and `endProgrammaticAnnotationMutation`). A handle write reads that state when it is called, not when the engine runs it. A user change during a reconcile is reported. An update that changes only fields the engine does not hold, such as `custom`, commits nothing and reports nothing. An update that changes the kind or the page replaces the annotation. A replacement that cannot load fails before the delete, or puts the original back.

`getAnnotations()` misses the PDF's own annotations until the engine lists them. `whenAnnotationsLoaded()` resolves then, and rejects while the engine cannot list them (`error` or `forbidden`), when the document fails to open, and after `destroy()`. A reconcile or an adoption MUST wait for it and MUST NOT treat a rejection as an empty list.

Viewer-shell KEEP / INTENTIONALLY_REMOVED / PRKS_REPLACEMENT lives in `tests/PDF_VIEWER_PARITY.md`. Manual UX checks live in `tests/PDF_VIEWER_MANUAL.md`. Highlight and underline colors come from `src/markup.ts` through the tool defaults of the annotation plugin. The toolbar tools and the selection menu use the same tools. Application JS talks only through `PrksPdfViewerHandle`.

The outline panel reads bookmarks from the outline plugin. It ignores the destination zoom so the reader keeps theirs. `src/outline.ts` finds the entry of the place in view.

Page labels come from the application through `setPageLabels`. The viewer does not read `/PageLabels` from the document. `src/page-labels.ts` holds the page-box rules and has no imports, so Node can test it alone.

The application passes the names of the page, zoom, markup and history controls in `toolbarLabels`, from its message catalog (`pdfViewer.*`). `src/toolbar-labels.ts` holds the English names for a host that passes none.

The zoom percentage is a PRKS menu (presets plus Fit width/page). Narrow panes hide Highlight/Underline/Undo/Redo behind More tools using a container query at 750px. The toolbar wraps to a second row at any width where its controls do not fit, so every control stays in reach. A pane of 520px or less moves Zoom in and Zoom out into the zoom menu. In Work mode it also moves Previous and Next page into More tools, and Pointer and Pan on a touch screen. The other modes have no More tools menu and keep both in the toolbar.

The application passes `shortcutLetter`, which gives the Latin letter of a key press on any keyboard layout. Without it a standalone viewer has no Ctrl/Cmd+F.

`src/reading-keys.ts` maps the reading keys to a move of the camera. It has no imports, so Node can test it alone. `onZoomChange` tells the zoom that the reader chose, as a fit or a level, and `initialZoom` takes it back. Without it the zoom is `auto`: fit width with a limit.

`src/place-history.ts` holds the places that jumps left. Every command that moves the reader to another place goes through `ReadingPlaces.jump`. A host asks for it with `goToPage(page, { jump: true })`; a restore of the last page is not a jump.

`src/reader-fit.ts` fits the width by the usual page width (`src/page-width.ts`). The engine fits the widest page. It also puts one or two pages in a row. `onSpreadChange` tells the choice of the reader and `initialSpread` takes it back. A pane that is too narrow for two pages does not change the choice.

The host passes `pageColor` (a store with `read`, `write` and `subscribe`) when it keeps the page color. `src/text-gap.ts` reads which pages have no text, only after a drag over an empty page or for an open Find. `onTranscribeRegionRequest` adds the way to type the text.

The stage owns scrolling, Ctrl/Cmd+wheel zoom, pinch zoom, pan, word snapping and selection handles. The page area is a camera, not a scroll element: move it with the handle (`goToPage`) or with wheel events on `.prks-pdf-stage-view`, never with `scrollTop`.

`tests/browser/pdf_viewer.html` checks the built viewer by itself. `python tests/browser/pointer_capture.py` runs it, then the real-mouse leave-page / leave-viewport checks (Playwright, not a runtime dependency, not collected by `python run_tests.py`). The E2E gate runs that script once. Synthetic events in `tests/browser/pdf_viewer.html` do not prove pointer capture.
