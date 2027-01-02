# PRKS Vue frontend agent instructions

These rules apply to `frontend-app/` on top of the root `AGENTS.md`.

`frontend-app/` is the Vue 3 + TypeScript source. Node/npm are build tools; the Python runtime serves the output of `python scripts/build_frontend.py`, which Git ignores. The sibling `frontend/` tree holds the shipped shell, classic runtime, offline/sync machinery and the built Vue bundle. Load `frontend/AGENTS.md` only when a change crosses that bridge or depends on its runtime contracts.

## Code Review Rules

- Check changed components and services against the existing owner and
  bridge contracts below. Flag duplicate route, workspace, save, query or
  durable-operation state that can diverge, or a service bypass that skips
  validation, owner checks or required cache invalidation.
- Trace async results and resource cleanup through route ownership, edit
  generations and component unmount. A late completion must not mutate
  a replaced owner or lose an edit. Load the shared runtime contracts
  when the change crosses the classic/Vue boundary.
- Verify changed user-visible workflows against `DESIGN.md`, `docs/ui/` and the
  authoritative feature contracts, including refusal and recovery states.
  Check regression tests at the boundary that owns the behavior; do not
  require duplicate coverage of generated code or mechanical checks.

## Ownership

- `env.d.ts` declares every classic/Vue window crossing (`PrksClassicGlobals`, `PrksVueGlobals`, `PrksVendorGlobals`); `src/bridge-crossings.test.ts` fails an undeclared Vue read or publication and a declaration without its reader or publisher. `docs/frontend-migration-boundaries.md` gives each family's owner and reason. A new crossing gets its declaration, or it is migration debt. Delete compatibility code once its last consumer has crossed.
- New UI goes in `frontend-app/src/`. The Folder, Person, Person Group, Playlist, New File, Link Person to Work and Edit Profile Using Template bodies (`src/features/create-forms/`) the Saved View body (`src/features/saved-views/`) and the restore confirmation (`src/features/settings/RestoreConfirmForm.vue`) render inside `ModalHost` as `ModalDialog` shells (`src/modal/`), which own open state; `ui.js` `openModal` / `closeModals` reach them through `window.prksModalHost`. Settings keeps its own classic shell with a Vue body.
- Never add a second route, workspace, durable-operation, offline or server-state model, or a second workspace snapshot. `tests/test_frontend_architecture_bans.py` refuses Vue Router, Pinia and a second QueryClient.
- TanStack Query orchestrates disposable server reads where adopted; it never owns durable operations or acts as an offline queue. VueUse is for generic browser lifecycle only.
- Settings content is `src/features/settings/`; `#settings-modal`, its open/close/Escape/focus return, device and library persistence (`/api/settings`), backup, restore and cache operations stay classic.

## Design and components

`DESIGN.md` and `docs/ui/` are authoritative for user-visible behavior; read the sections for the component you change. Storybook is a maintainer catalog, never a separate source of product behavior.

- Reuse `src/components/` before adding another button, icon button, message, state, status, card, header, tab or modal family: `PrksButton` (`primary`, `secondary`, `ghost`, `danger`, `quiet-danger`), `PrksLinkButton` (a real `<a class="prks-btn">`), `PrksIconButton` (the `.prks-icon-btn` family only), `PrksField`, `PrksInlineMessage`, `PrksState`, `PrksStatusText`, `PrksSectionHeader`, `PrksScopeLine`, `PrksRelSummary`, `PrksResearchRow`, `PrksResearchSectionHead`, `PrksDisclosureButton`, `PrksWorkCard`.
- Deliberate exceptions: New Folder Save (`#save-folder-btn`) and New File Create File (`#save-work-btn`) stay native buttons (their opening guard needs a same-turn reopen-and-save that `PrksButton`'s busy state would swallow). Icon-only controls in the `.prks-btn` family (folder-tree New folder, expand/collapse, playlist rename/cancel) stay raw. For Argument target verdicts, use `PrksChoiceGroup` for two to four current choices. Keep the fallback label and select directly inside `.prks-arg-row` for other catalogs and retired values. Both controls carry `data-field="verdict"`. Comboboxes, segmented status, the notes editor and advanced-search rows stay specialized.
- `PrksField`: bind the slot's `labelledBy`/`describedBy` on the control; help then error; `required` shows the one required mark and sets `aria-required` on the control. `PrksRelSummary` renders plain text and same-app links only, never markup.
- `src/modal/ModalHost.vue` is the one dialog presenter (confirm, alert, prompt, unsaved), installing `window.prksModalHost`; classic dialog helpers delegate to it. It also renders the create-form `ModalDialog` shells and owns which is open, each opening's baseline and readiness (`src/modal/dialogs.ts`). A form registers its own opening, close and Escape steps with `useDialogLifecycle`; do not add per-form hooks to `ui.js`. The remaining classic shells (Settings and the master add chooser; see the dialog inventory in `docs/frontend-migration-boundaries.md`) and leave decisions stay outside it.
- `src/palette/CommandPalette.vue` only paints `prksCommandPaletteView` and sends intents; `command-palette.js` stays the only catalog, search and dispatch owner.

## Messages and formatting

- User-facing text, accessible names and validation messages come from `t()` in `src/i18n`; dates, times, numbers and lists from `formatters()`. Rules, catalogs and the hard-coded string check: `docs/i18n.md`.
- `window.prksI18n` (`frontend/js/i18n.js`, built from `src/i18n/runtime-entry.ts`) is the one message runtime. Never import i18next, add a second catalog or keep locale state elsewhere.
- Never translate identifiers, stored values, enum values or API error codes; map them to message keys. Library content is never translated.
- `src/i18n/untranslated-baseline.json` only shrinks. A change that adds text to a file translates it; it does not raise the count.

## Routes and workspace

- `src/routing/route-model.ts` is the only hash parser and route registry; classic JS reaches it through `frontend/js/route-model.js`. Work statuses and People roles come from `src/domain/`, never from routing or a local copy.
- `src/route-surface/` is an owner-scoped bridge from the TabContext runtime into Vue, not a router. `PrksRouteInstance` (`routes.ts`) is one mounted owner's identity. The coordinator presents every feature through `prksPresentVueRoute` (`app.js`) and dismisses through `prksVueDismissRoute`; feature presenters validate their fields. Owner resources are released by the route component's unmount. Stale generations and late completions never touch a replaced owner.
- Work detail is the `work` member (`prksMountWorkDetail`); the video pane is Vue (`WorkVideoPane`). Panel, metadata, notes and PDF annotation bridges stay classic.
- `src/workspace/` is the typed canonical workspace model and pure transforms; `src/workspace-shell/` renders a projection and sends intents; `frontend/js/workspace-tabs.js` is the live effect coordinator. `src/app-shell/` paints sidebar, ribbon and create menu from the shell snapshot; active href, origin and TabContext stay in `navigation.js`.
- `src/lifecycle/tab-leave.ts` is the serialized leave decision and knows nothing about drafts, PDF sync, dialogs or DOM; feature probes answer those. `src/lifecycle/owner-resource.ts` is the external resource lifetime TabContext hosts (rules in `docs/agent-rules/frontend-workspace.md` "TabContext owns route runtime").
- `src/lifecycle/editor-recovery/` is browser-local draft recovery (built to `frontend/js/editor-recovery.js`). Its storage is scoped per signed-in user (`recoveryNames(scopeKey)`) and nothing is stored without a confirmed scope. It never writes the operation queue (`prks-local-v2:<scope>`) and never decides that a body was saved. It restores automatically only a complete draft on a server-verified base with no live owner; a closed tab is proven by its lock disappearing or its pagehide record, never by silence. Every Review action goes through `frontend/js/work-note-recovery.js`, which re-plans and adopts by compare-and-swap; add a Work note kind there, not a copy. Deleted-Work cleanup arrives only through `work-lifecycle-state.js` and removes only lineages whose owner is this page or proven gone. The module docstrings hold the details.

- `src/lifecycle/note-save.ts` is the one save state of a note editing session (built to `frontend/js/note-save.js`, `prksNoteSave`). Callers change a session's text, edit generation, save tokens and state only through it, and read status through `noteSaveView`; they never copy those fields onto an editor resource.
- `src/sync/reconcile.ts` is the one ACK ordering rule and pending overlay for every browser sync family (built to `frontend/js/sync-reconcile.js`, `prksSyncReconcile`). Families call it; they never compare revisions or read times themselves. Rules: `docs/local-first-sync.md` "ACK ordering: one shared core".

For changes to the classic coordinator, offline runtime, service worker, durable families or shared browser lifecycle, also load `frontend/AGENTS.md`; for offline/sync work, `docs/agent-context/sync-map.md` and `docs/agent-rules/offline-pwa.md`.

## API and state boundaries

- Components call `src/api/` and the typed service layer, never raw transport. Keep transport DTOs separate from PRKS domain types.
- OpenAPI owns wire schema. `src/api/generated/openapi.ts` is generated from `docs/api/openapi.json`, the one document built from the route table (`npm run openapi:types`, checked by `npm run openapi:check`). Never generate clients, hooks, cache logic or domain services from OpenAPI, and generated types never replace runtime response parsers. Feature view models (for example `src/features/positions/types.ts`) are not aliases of generated types.
- #310/#311: do not assume PRKS stays single-owner, tied to one host path, or one process, but do not build future account or storage behavior in an unrelated slice; consume API contracts as they land.

## Toolchain and validation

Use the Node version pinned in `package.json`. Prefer the narrowest checks:

```bash
cd frontend-app
npm ci --ignore-scripts
npm run typecheck
npm run lint
npm test
npm run build
```

Build Storybook only when story work needs it. Browser E2E follows `tests/e2e/AGENTS.md`.

The bundle in `frontend/vue/` and the bridge scripts in `frontend/js/` are built from this package and ignored by Git: never hand-edit or commit them. `npm run build` here writes them; `python scripts/build_frontend.py` also writes the dependency manifest and `frontend/sw.js` that the app needs.

## Cross-boundary changes

Preserve the owning contract instead of reimplementing it in Vue: UI in `DESIGN.md` and `docs/ui/`; runtime, offline and workspace bridge in `frontend/AGENTS.md`; offline/sync in `docs/agent-rules/offline-pwa.md`; API architecture in #45, #179, #310; the Work/Manifestation/Asset model in #60 and `docs/work-identity-model.md`. Prefer a small typed adapter at a boundary over duplicating domain, routing, storage or sync logic.
