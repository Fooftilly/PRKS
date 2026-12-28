# PRKS frontend agent instructions

This file governs the shipped `frontend/` runtime. It applies on top of the root `AGENTS.md`. Vue/TypeScript source in `frontend-app/` has its own `frontend-app/AGENTS.md`; load both only when a change crosses the bridge, shared workspace/runtime ownership, or offline/sync behavior. Classic/Vue window crossings are declared in `frontend-app/env.d.ts` and checked by `frontend-app/src/bridge-crossings.test.ts`; their owners are in `docs/frontend-migration-boundaries.md`. A new crossing gets its declaration there. `DESIGN.md` and `docs/ui/` are authoritative for UI and interaction; read the sections for the component you change.

## Code Review Rules

- Trace changed navigation, editor, PDF and workspace behavior through the
  owning TabContext. Check late completions, changed generations, unmount,
  split views, unsaved edits and leave guards. Flag writes or repainting
  against a replaced owner, lost drafts or unreleased owner resources.
- Follow a changed mutation from user intent to durable enqueue, server
  outcome, acknowledgement and reload/reconnect. Check retry, conflict,
  multi-tab ordering and overlay convergence against the applicable
  Offline / PWA contracts. Flag duplicate writes, premature success, lost
  intent, stale bases or caches treated as canonical.
- For route, request, cache and Vue bridge changes, check the canonical
  owners defined below and in the files for single areas. Flag parallel state or request paths that diverge
  from the owner contract. For user-visible changes, verify the affected
  workflow against `DESIGN.md` and `docs/ui/`, including loading, refusal and recovery.

## Rules for single areas

Read the file for the area that you change, and only that one.

| Change | Read |
| --- | --- |
| Navigation, tabs, panes, drag and drop, leave guards, drafts, TabContext, workspace storage | `docs/agent-rules/frontend-workspace.md` |
| A route, a page, or how a page gets its data | `docs/agent-rules/frontend-routes.md` |
| The page of a file, its panel, notes sessions or the PDF runtime | `docs/agent-rules/frontend-work-detail.md` |
| A request, a server read, TanStack Query, reachability | `docs/agent-rules/frontend-requests.md` |
| Offline, sync, service worker, client cache | "Offline / PWA" below |

## Vue application

### Build and ownership

- Interface text comes from `prksI18n.t(key, params)` and dates and numbers from `prksI18n.format` (`frontend/js/i18n.js`, loaded first). Static shell text uses `data-i18n` / `data-i18n-attr`. Rules: `docs/i18n.md`.
- Read a message when it is shown (a function or getter), never into a load-time constant. Markup in a message goes through `prksTHtml`. Stored default values stay English with an `i18n-exempt` comment. Node harnesses and `vm` contexts that load a migrated script need `frontend/js/i18n.js` first.

- `frontend-app/` is the Vue 3 + TypeScript source (Vite, `vue-tsc`, Vitest; Node `>=24.15.0 <25` for maintainers only). The Python runtime serves the built bundle `frontend/vue/prks-vue.js` (`python scripts/build_frontend.py`, not in Git) and never runs Vite. Component CSS is inlined into that bundle.
- `frontend/js/` keeps the classic runtime owners: route coordinator, durable/offline operations, the Settings and Create New Entity modal shells, the shared backdrop (`openModal` / `closeModals`), folder tree, PDF, graph and workspace effects. Do not rewrite them only because they are classic JavaScript. Migrated UI goes in `frontend-app/src/` and must not add a second workspace or application state model.
- No Vue Router, Pinia or second QueryClient (`tests/test_frontend_architecture_bans.py`). Use VueUse only for generic browser lifecycle (listeners, observers, timers), never for PRKS route, workspace, durable or preview semantics.
- TanStack Query is used only for performance diagnostics, read-only deployment settings, the read-only storage status, the read-only backup overview, Publishers, Saved View records and Research Projects. Route surfaces pass the one QueryClient (`prksQueryClient()`) to `useQuery`. Query keys come only from `prksQueryKeys` (`frontend-app/src/query/keys.ts`; same check): one domain prefix per family, never a URL. Every online write that was sent invalidates its domain's `all()` prefix, on success or failure, instead of editing cached rows. The query cache is never persisted and is not an offline queue.
- The Settings modal body is Vue, teleported into `#prks-settings-root`; `#settings-modal` stays the shell for open, close, Escape and focus return. The shared confirm/alert/prompt/unsaved dialogs are the Vue modal host.

### Primitives, Storybook and lint

- Reuse the primitives in `frontend-app/src/components/` (`PrksButton`, `PrksLinkButton`, `PrksIconButton`, `PrksField`, `PrksInlineMessage`, `PrksState`, `PrksStatusText`, `PrksSectionHeader`, `PrksWorkCard`, …) before adding another button, message, state or heading component. They keep the existing `.prks-*` classes, which stay in `frontend/css/style.css` while classic JS uses them; do not split or copy that stylesheet. Icon-only controls that intentionally use `.prks-btn` (folder-tree New folder, expand/collapse, playlist rename/cancel) stay raw.
- Storybook is build-time only (`npm run storybook`, `npm run build-storybook` in `frontend-app`); never commit `storybook-static/` or put its output in `frontend/`. The browser story runner is deferred until an addon supports this Vitest major; do not add a Playwright story runner. Storybook MCP is user-level setup (`frontend-app/README.md`).
- Vue/TS lint is `npm run lint` in `frontend-app`; the root ESLint config is the legacy JavaScript bug-rule set.

## Cross-boundary bulk mutations

Use the transactional backend bulk mutation wherever one exists; never substitute per-Work writes or give up atomic validation.

## Command palette

- Commands are explicit allowlisted actions; never execute query text as JavaScript or a dynamic method name.
- Navigation commands use prksNavigate() and canonical hash routes. Reuse existing modals and handlers instead of palette-only forms.
- Global shortcuts never fire while the user is typing or another modal owns focus.
- Palette queries are ephemeral UI state: never persisted or logged. `CommandPalette.vue` paints from `prksCommandPaletteView`.
- A command that depends on transient palette state (for example `state.splitPlacement`) snapshots it before `closePalette()`, which clears it.

## Settings

Settings category navigation is presentation state; it must not create another settings persistence model. The active category is an in-memory ref, never stored or routed. Inactive panels are hidden and inert, never recreated, so switching never resets a running backup, a chosen restore file or an in-progress value.

Performance diagnostics loads on first activation of the Diagnostics category and stays in TanStack Query until Refresh or Reset (an online mutation, no retry). Deployment settings and the storage status load on first activation of their category and read again each time it reopens; they have no writes. The backup overview reads when Backup opens, after each backup, and at each opening of the restore question. Do not move durable or offline mutations into TanStack Query.

## Saved Views

- Saved Views store search definitions, never cached work membership. Running one reuses the normal search; no parallel engine.
- Names and definitions are private: never in logs or diagnostics.
- Expanding the definition needs an explicit schema/search contract, never executable rules. No per-view polling or notifications.

## Research network

- Concepts, Positions and Arguments/Stances are canonical PostgreSQL records. Work↔Concept membership is never Work metadata.
- A Work references a Concept only through explicit `[[concept:Name]]` in its Research Note (`text_content`); Reminders (`private_notes`) and plain prose never link. Saving a note creates unknown valid Concepts in the same transaction; removing references never deletes a Concept.
- A Concept rename keeps the old name as an alias; case or spacing-only changes do not add one. Multiple parents are allowed, cycles are refused. Do not add Glossaries, Senses, Debates or Theories as a side effect.
- Arguments are referenced by stable id (`[[argument:A-id|Label]]`) and never auto-created. Every target needs a verdict. Counter/Response Arguments are reverse queries, not a stored list.
- The note-reference index is derived (`derived` schema), never canonical and never backed up. Its failure never rolls back a note save. Concept and Argument delete checks read the canonical notes, never only the derived index.
- Research names, definitions, aliases, text, verdict labels, pages, markup and snippets are private; never log them.

## Research Graph

- The Research Graph is a read-only derived projection: never canonical storage and never a reason to allow a destructive change. Do not add canonical graph persistence or a schema change merely to render it. Graph UI and filter state are runtime-only. The layout choice and the records moved by hand stay on the device, for each account (`research-graph-layout.js`).
- Graph node IDs are namespaced by entity type. Work→Concept and Work→Argument edges come only from explicit note references, never from prose, PDF text, tags or similarity. Argument source edges and note-mention edges stay distinguishable.
- `frontend-app/src/features/research-graph/` paints the chrome; the coordinator loads `prksOfflineResearchGraphFetch` and mounts Cytoscape with `renderResearchGraph`. The instance is the pane's `researchGraph` registration on the owner-resource registry and is not warm-suspendable; Main and Secondary keep their own, and destroy releases the instance, listeners, observer and pending frame. A stale completion never mounts into a replacement owner.
- Only the focused pane's runtime writes `#prks-graph-inspector`; the right panel follows its `hasSelection()`. Toggling the inspector only resizes, never `fit()` or relayout.

## Offline / PWA

Offline/local-first work has a large domain contract kept outside this file. **Before changing offline, local-first, sync, service-worker, conflict/revision or client-cache behavior, or tests that encode them, read `docs/agent-rules/offline-pwa.md` as the router, then load `offline-foundations.md` plus only the leaf files `docs/agent-context/sync-map.md` selects.**

Always:

- Disposable read cache belongs in `offline-store.js`; durable unsynchronized intent in `local-store.js`; editor draft recovery in `editor-recovery.js`, never `prks-local-v2:<scope>`.
- Never make disposable cache authoritative for unsynchronized work.
- `local-store.js`, `sync-runtime.js` and `offline-runtime.js` are type-checked with JSDoc and `checkJs`, run by `npm run typecheck` in strict mode (`frontend-app/tsconfig.classic-sync.json`). Keep them at 0 errors with JSDoc types. Shared contracts go in `frontend-app/classic-sync-types.d.ts`; cache shapes and ACKs of the offline runtime in `classic-offline-types.d.ts`; IndexedDB stores and writer inputs of the local store in `classic-local-store-types.d.ts`; a global they read goes in `classic-sync-globals.d.ts` (guarded) or `classic-sync-page-globals.d.ts` (loaded first). Never add `@ts-ignore`, `@ts-nocheck` (same check as for Vue Router) or a weaker config. See `docs/frontend-migration-boundaries.md` "Type checking the durable runtime".
- A conflict leaves the queue only through `prksSync.resolveConflict(op, choice)`. `'apply'` queues the intent again; `'discard'` runs `prksOfflineDiscardOperation(op)` before the row goes, so a refused discard keeps it; `'adopted'` is only for a caller that reconciled the server's answer through a `prksOfflineReconcile*` call first. A conflict surface never calls the store's `resolveConflict`, the discard or a cache mark itself. A new durable operation type needs its rule in `DISCARD_CONSEQUENCES` (`offline-runtime.js`).
- Online and offline mutation paths converge on the same domain semantics; keep the revision, conflict and acknowledgement contracts instead of adding a second sync path.
- When you intentionally change an offline invariant, update the leaf contract and its regression tests. Current status lives in `docs/local-first-rollout-status.md`.

## Interaction feedback

- The pending-annotation-sync leave guard (the `pdf-sync` probe in `pdf-work-runtime.js`, registered on `prksTabLeave`) stays a native synchronous `window.confirm` and completes before any async draft confirmation. It is the only native confirm. Person and Work draft leave guards use the styled async confirmation, awaited by `awaitLeave()`.
- Every other confirmation uses the shared helpers; both PDF annotation-delete entry points use `prksConfirmDeletePdfAnnotation()` in `ui.js`.
- `prksSetButtonBusy(button, busy, { busyLabel })` is the busy-button helper for slow async mutations. Restore it in a `finally`.
