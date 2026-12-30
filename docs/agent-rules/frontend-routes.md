# Routes and route surfaces

These rules belong to [frontend/AGENTS.md](../../frontend/AGENTS.md). Read them before you change a route, a page or how a page gets its data.

## Routing and route surfaces

- One typed route model, `frontend-app/src/routing/route-model.ts`, owns the hash parser, canonical hashes, route names/params and `ROUTE_META`. It is built to `frontend/js/route-model.js` (`prksRouteModel`), which `navigation.js` aliases onto `window`. Never add a second parser, registry or copy of its lists. Work status and People role vocabularies are domain values (`frontend-app/src/domain/`), imported by the parser, not the other way round.
- Every registry name except `unknown` has exactly one `case` in the `app.js` `switch (route.name)` dispatch (`tests/test_frontend_route_model.py`).
- TabContext, Main/Secondary ownership and tab routing stay in the classic runtime. `frontend-app/src/route-surface/` bridges a route into one Vue view per owner: `PrksRouteInstance` holds route name, params, canonical hash, Main ownership and generation. `readRouteSurface` sees only its own owner. Presentation goes through `prksDeliverVueRoute` / `prksVuePresentRoute`; there are no per-feature `window.prksVuePresent*` entry points. Unrecognized hashes stay classic.
- Route-local runtime never lives on `window`. Generations are never compared across TabContexts. A Vue route view renders content and never mutates shell state.
- Shell chrome (`frontend-app/src/app-shell/`: sidebar, ribbon, create menu) reads the snapshot `prksSyncSidebarActive` publishes through `prksNoteShellChrome`. Disclosure preferences stay `prks.nav.*Expanded` via `prksWriteNavExpandedPref`.
- The search query codec is `frontend-app/src/features/search/codec.ts`; classic callers use the `prksSearchQueryCodec` bridge (`frontend/js/search-query-codec.js`).

## The route-surface pattern

Most library routes follow one pattern: the classic coordinator in `app.js` resolves the effective, offline-aware projection (pending creates, deletes, field edits and overlays) for the owning TabContext and generation, and the Vue feature in `frontend-app/src/features/<route>/` paints it and sends typed intents to the existing durable APIs. In that pattern Vue never fetches the projection, reads the durable queue, uses TanStack Query for it, or keeps a feature store. Routes that follow it: Progress, Recent, Concepts, Positions, Arguments/Stances, People and role views, Person Groups, Playlists, Folder detail, File types, Tags, Search.

Route-specific rules:

- Work cards use the shared `PrksWorkCard`. Each card collection releases its thumb preview and lazy thumbs when its source changes and on unmount.
- Index "New" actions record the owning TabContext; the modal then navigates that still-valid owner with `{ tabId }` and does not read `location.hash`. Ribbon and command-palette creation open the modal without an origin. A stale origin never navigates a replaced pane.
- Reconnect refresh skips owners in edit mode (`ctx.ui.argumentEditing`, `personDetailEditing`, `playlistEditing`).
- Concepts: the Definition and Aliases editors read their base (text plus revision from the one `concept-state` entry) when they open, never at Save, and Save returns `changed_elsewhere` when PRKS no longer holds the text the editor showed. A stale aliases Save preserves another tab's renames and aliases until the user chooses. Rename and parents still read their base at Save.
- Concepts, Positions and Arguments share research-index search and markdown fallback (`frontend-app/src/research-index/`); each route owns its copy, ids and intents. Do not force Playlists through it. Generated OpenAPI types (`frontend-app/src/api/generated/`) are transport types, never the effective projection type.
- People: the profile form edits one `personProfileDraft` in the focused Person pane; the sidebar is a summary. `prksRemoveWorkRoleLink` is the one Work-role unlink helper for Person and Work pages.
- Folder detail: layout, hierarchy nav and its refresh stay in `frontend/js/components/folders.js` (`prksCommitFolderDetailSurface`), which publishes a typed tree snapshot that Vue renders. Tree expand/collapse and the filter live on `ctx.ui.folderTree`, one per pane.
- Tags: alias add/remove stay raw requests in `frontend/js/components/tags.js` (aliases are not part of a cached tag list); delete and merge go through `prksDeleteTagDurably` / `prksMergeTagDurably`. Each intent rechecks the owner after confirm and before the write and repaint. A failed post-write reload keeps the existing list and shows the refresh failure, never the empty state.
- Search and Saved View detail are Main-only and share one result boundary: the coordinator runs `prksEffectiveSearchResults`; the server decides membership and results are never cached or stored with a view. A failed read is a failure, never zero results.
- Main-only, online-only routes (offline shows the Vue page state `offline` through `prksRenderPageState`): Search, Saved Views, Publishers, Processing.
- File types (`#/types`, `#/types/:docType`) are Main-only and render from the cached works-browse snapshot offline; only a missing snapshot shows the page state `unsaved`.

Routes that own their server state through `prksApiRequest` and TanStack Query:

- Saved Views: `frontend-app/src/features/saved-views/` owns records end to end through the typed client and `records.ts`, which every surface uses; classic callers reach it as `window.prksSavedViewRecords`. Reads always ask the server; a 404 detail is `null`. Writes are TanStack mutations (no retry) behind `prksOfflineGuardMutation`, except `closeCreate`: the close of a create PRKS may already have committed must be sent whenever it can reach PRKS, and the dialog keeps the create held until a close or a same-key resend is answered. An open detail follows writes and re-resolves its route only when its record changed, was deleted or cannot be read. The dialog is the Vue `SavedViewForm`, rendered by `ModalHost` as the body of the `#saved-view-modal` `ModalDialog`. The full dialog inventory is in `docs/frontend-migration-boundaries.md`.
- Publishers: `frontend-app/src/features/publishers/` with the typed client, list under `prksQueryKeys.publishers.inUse()`. No durable queue. A failed refetch keeps rows and shows the refresh failure.
- Research Projects: `frontend-app/src/features/projects/` reads Projects, questions and links through `records.ts` under `prksQueryKeys.projects`, over the offline entity cache (`project`, `project-index`, `project-references`). Every write is a durable operation through `window.prksSync.store`; no page calls a write route. `frontend/js/project-state.js` applies pending operations to the acknowledged values for display. Edits send the revision the editor opened on, and a move names the question it goes after.
- Read failures report once to `/api/client-errors` under the query's `meta.clientErrorSource`, never with an id or body.

Processing (`#/processing-files`) is the PostgreSQL upload queue (`frontend-app/src/features/processing-queue/`), mounted only once the session confirms PostgreSQL content mode.
