# Workspace, tabs and panes

These rules belong to [frontend/AGENTS.md](../../frontend/AGENTS.md). Read them before you change navigation, tabs, panes, leave guards, TabContext or workspace storage.

## Navigation

- Internal navigation uses `prksNavigate`, never `window.location.hash` or `window.open` (`tests/test_frontend_workspace_tabs.py`).
- Normal navigation targets the originating TabContext (the link's owner, or the focused context for palette/global commands); sidebar chrome navigates Main. Ctrl/Cmd-click and middle-click open a background tab. Alt-click and `target: "tile"` open a Secondary leaf when the route is tile-capable.
- The link layer intercepts clicks in the capture phase, so `handleNavEvent` must bow out entirely (no `preventDefault`, no `stopPropagation`) for a destination marked `aria-disabled="true"`. The owning component then refuses and explains from a bubble-phase `click`/`auxclick` handler. Offline pages rely on this.
- Clicks inside the shared `#panel-content` resolve their owner from `panel.dataset.prksOwnerTabId` (checked against a live TabContext), never from Main, focus or `location.hash`. Main is the fallback only for shell-global links.
- URL always represents Main. Secondary routes never touch History; Make main uses `replaceState`. Tab switching never creates a contextual Back origin. Do not add route-level global runtime state.

## Model and roles

- The canonical workspace model is `frontend-app/src/workspace/` (built to `frontend/js/workspace-model.js`), the only tree and structural-state implementation. Its pure planners (`planCloseTab`, `planSplitLeaf`, `planMakeMain`, …) and tree helpers (`splitLeaf`, `removeLeaf`, `replaceTabId`, `normalizeTree`, …) are the only way to change structure; never mutate `secondaryTree` or `state.tabs` directly.
- `workspace-tabs.js` holds the one live workspace and coordinates effects (leave preflight, History, persistence, mount/park/destroy). It publishes a frozen projection through `prksWorkspaceSubscribe`; subscribers own no state. Do not add a Vue copy of the snapshot, a second tab list or a second focus/Main owner.
- `frontend-app/src/workspace-shell/` is presentation only: tab strip, Main frame and the recursive Secondary tree, sending intents back. Content hosts (`workspace-hosts.js`, keyed by `tabId`) are reparented, never recreated, except on close. After both teleports the shell calls `prksWorkspaceOnShellCommit` for focus restore, overflow measurement, then reveal.
- Main is the single root pane and never splits. Secondary is a recursive tree: `null`, a bare `{ type: "leaf", tabId }`, or `{ type: "split", id, axis, ratio, first, second }`. A tab appears at most once; Main's tab never appears in it. Split ids are stable in-memory keys, never persisted. Removing a leaf normalizes the tree (single-child splits collapse; no leaves means `null`).
- Tile-capable routes: works, people, concepts, positions, arguments, playlists, folder detail. Do not add more as a side effect of other work.
- At most `PRKS_MAX_VISIBLE_TABS` (4: Main plus 3 Secondary) TabContexts are mounted. Stacked mode mounts only Main.
- User-facing copy is Split view, Split right, Split down, Make main, Hide from split, Hide split / Show split. Internal names (`tile`, `secondaryTree`, split ids, `mainTabId`) are never shown.

## Operations

- Opening in split is additive and never evicts a leaf. Placement is unambiguous only with no tree, exactly one leaf, or a focused leaf; otherwise, and at the pane cap, the operation fails closed with an announcement and no state change. New Tab is the only fallback that creates a parked tab regardless.
- Existing parked tabs are tiled with `prksWorkspaceTileTab(tabId)`; split right/down onto a leaf uses `prksWorkspaceSplitLeaf`, reusing or creating one tab, never duplicating.
- Close: a Secondary leaf's close removes it, normalizes the tree, touches no other leaf's TabContext, and moves focus only if it held it (closest sibling, then depth-first order, then Main). Main close promotes the first Secondary leaf, then the tab-strip neighbor, then Home. Closing the last tab fails until Home is minted. Batch close preflights every mounted tab and aborts entirely on any rejection.
- Hide split parks every visible leaf atomically and keeps the tree for Show split. Hide from split removes one leaf and keeps its tab parked. Neither duplicates a tab.
- Make main is an in-place role swap from any depth (`replaceTabId`): every TabContext survives; only placement and Main chrome change. Any promotion is `Promise<boolean>` and first runs `preflightMainPromotion()`: an old Main that cannot tile must pass `awaitLeave(oldMain.id, oldMain.route)`. A rejected preflight changes nothing (popstate restores the URL).
- Focusing a tile never promotes Main, changes the URL, remounts, or resets PDF/editor state. Clicking a visible leaf's tab focuses it in place. After close, hide, split, Make main or narrow fallback, focus returns to the resulting tile or its tab control.
- Secondary tile headers have grip, icon, title, a **Pane actions** control and Close. Infrequent actions open `prksWorkspaceOpenTabMenu`; do not add a second action list.

## Parking

- Parked tabs: cold-parked tabs make no requests and own no live DOM or resources. Tab switching may warm-suspend a PDF Work (three-context LRU) by reparenting its root into `#prks-tab-warm-parking`; resume only resizes. A Work with active metadata editing is never warm-parked. Eviction, close, hide, narrow fallback and teardown cold-unmount. Non-PDF routes always cold-park. Warm state is never persisted.

## Leave guards and drafts

- Person profile, Work metadata and Passage title (`ctx.ui.passageTitleDraft`) editor drafts are TabContext runtime state, never persisted. Research Project editor drafts are page state that `features/projects/drafts.ts` also writes to editor recovery storage (kind `project-record`). Focusing another pane never prompts. Anything that replaces, unmounts, parks or destroys a context with a dirty draft preflights through `prksTabLeave` (`frontend/js/tab-leave.js`). Rejection is an atomic no-op. Batch operations preflight all affected contexts first; concurrent attempts on one owner are serialized; `prksRenderTabRoute` does not ask again after approval.
- Person and Person Group editor state lives on the owning TabContext (`ctx.ui.personGroupIndex`, `personGroupEditing` / `personGroupMembersEditing`, which are mutually exclusive), never in a `window` singleton or module map. People-library search is the Vue index's local state plus sessionStorage `prks-people-library-filter`.

## Persistence

Workspace logical state is persistent; workspace runtime state is ephemeral. `frontend/js/workspace-persistence.js` owns all workspace storage and takes each save, replay, obligation, link and switch decision from `frontend-app/src/workspace/named-decisions.ts`; `tests/test_frontend_workspace_persistence_owner.py` checks both. What is stored, the scope key, the order of a restore and the transaction and revision rules are in `DESIGN.md` ("Workspace persistence").

- A tab on an unknown route is stored at the last known route in its history (else `#/folders`), so a typo or stale link never costs the other tabs. An autosave that still fails validation removes the stored one and resumes normally once the workspace is persistable again.
- The decisions and the stored layout model (`frontend-app/src/workspace/persisted.ts`) are built into `workspace-model.js`. `workspace-persistence.js` reads inside the transaction, asks them, and writes what they decide in the same transaction. Never add a second copy of a record in `localStorage`.
- `tests/browser/run_workspace_named_selftest.js` and `run_workspace_persistence_model_selftest.js` check the storage rules. A change to the rules updates both.
- Opening a named workspace goes through `prksWorkspaceApplyLayout` (`workspace-tabs.js`), which preflights every mounted tab like a batch close and changes nothing on rejection. The Vue Workspaces dialog (`frontend-app/src/features/workspaces/`) only decides which tabs to skip (`prksWorkspaceMissingRoutes` in `api.js`; only a server 404 marks a record missing, and that read goes through the offline runtime so the 404 also drops the cached record) and reports them through `prksWorkspaceNotice`.

## Ratios and dividers

- Root width is workspace-owned: `mainSplitRatio` (default `0.58`) in workspace state; each Secondary split node owns its own `ratio` (default `0.5`). Routes never read or write ratios. Ratios follow roles, not tab ids, and never reset on Make main, hide/show or narrow fallback. Only preferred ratios persist, through `workspace-persistence.js`.
- The root divider, nested dividers (`.prks-splitter`) and the PDF drawer width handle share one separator in `workspace-split.js`. Do not implement divider drag, keyboard resize or ARIA anywhere else.
- Resizing is layout-only: no remount, rerender or leave guard, and no full workspace paint per pointer move (`prksWorkspaceSetMainSplitRatio` / `prksWorkspaceSetNestedSplitRatio` with `{ paint: false }` plus a CSS custom property). Nested minimums are measured against that split's own container. Tile content resizes through its own container sizing; never dispatch a synthetic window `resize` (ESLint `prks/no-synthetic-window-resize`).

## TabContext owns route runtime

- Route state: `ctx.navigation`, `ctx.lastResolvedRoute`, `ctx.entity`. Route DOM: `ctx.root`. Lookup: `ctx.query` / `data-prks-role`. Async lifetime: `ctx.beginRoute()` / `ctx.isCurrent(generation)`. Other values: `ctx.resources` / `ctx.setTimer`. Shell: `prksGetMainTabContext`, `prksGetFocusedTabContext`.
- External resources live in `ctx.resourceRegistry` (`frontend/js/owner-resource.js`). Register through `registerResource(ctx.resourceTicket(), …)` only; `ctx.setResource` refuses registry kinds. Suspendable kinds: `pdf` and `workNotes` (they live in the parked pane DOM). Non-suspendable: the Work role, tag, source and metadata sessions, Folder tag session, the Reminders field (`privateNotesEditor`) and `researchGraph`. Editor liveness requires `ctx.getResource(kind) === state` as well as the generation and entity checks.
- Warm park disposes non-suspendable sessions; owner-scoped sync subscriptions (`ctx.registerCleanup`) survive and patch the tab's entity, and the focused-panel refresh rebuilds sessions on resume. The registry never flushes: flushing stays on the leave path (`prksTabLeave`).
- Work and Folder Reminders share one session lifecycle (`PRKS_PRIVATE_NOTE_FAMILIES` in `ui.js`): the session holds unsaved text across entity switches, saves only against the base it was typed on, never coalesces over another pane's or tab's unsettled row, and reports `changed_elsewhere` when that base cannot be proven. Browser-local recovery uses `work-note-recovery.js`.

## Workspace drag and drop

- Drag is another input for the same canonical commands, never a parallel layout model. Pragmatic DnD sensors live in `frontend-app/src/workspace-dnd/`; PRKS owns the pure `WorkspaceDropIntent` resolver (28% edge bands, center is no-drop). `workspace-drag.js` is a geometry shim; never run two drag systems.
- Hover and preview never change state; drag state is never persisted. A drop commits through `moveLeafRelativeToTarget` or `prksWorkspaceReorderTab`.
- Moving a visible pane is one atomic tree transaction and not a leave: no PDF confirm, no notes flush, no remount. Dragging a pane to the tab strip parks it and does need leave preflight. Parked-tab insertion reuses its tab id. Main is never dropped into the tree. The pane cap blocks new leaves, not moves.
- Every cancellation path runs one idempotent cleanup that removes all visual state and leaves the workspace untouched. `prksWorkspaceCancelActiveDrag` is safe to call when idle.
