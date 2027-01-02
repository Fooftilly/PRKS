# Tabs and split view

This file is part of [DESIGN.md](../../DESIGN.md) and has the same authority.

## Workspace tabs

**Workspace tabs (stacked + tiled v1)** represent independently navigable PRKS pages. Cold-parked tabs are state only; ordinary tab switching may keep a bounded warm-suspended PDF runtime. Reserved names:

```text
.prks-workspace-tabs
.prks-workspace-tab
.prks-workspace-canvas
.prks-tile
.prks-tile--main
.prks-tile--secondary
.prks-tile--focused
.prks-tile-header
.prks-tile__body
.prks-splitter
```

The component gallery shows the accessible tab-strip structure (activation control, optional Split action, close control). A tablist MUST own only tabs: the strip container has no role, and an empty `role="tablist"` element owns the activation controls through `aria-owns`. Split, Close and the state marker stay in the strip, outside the tablist, so layout and Tab order do not change. The state marker is `aria-hidden`; a visually hidden suffix in the tab name carries its text. Main is permanently the single root pane and never recursively splits. Secondary is a recursive tree of `left-right`/`top-bottom` split nodes, up to a visible-pane cap (1 Main + 3 Secondary, i.e. 4 mounted TabContexts at once). Every split node owns its own local ratio (default 0.5), independent of the root Main/Secondary ratio and of every other split node.

User-facing copy uses **Split view**, **Split right**, **Split down**, **Make main**, **Hide from split**, and **Close**. Internal architecture still says tile / Secondary / `secondaryTree`; internal identifiers like split-node IDs and tree paths are never user-facing.

Parked tile-capable tabs expose a Split action that calls `prksWorkspaceTileTab(tabId)` (no duplicate tab). The workspace Split control is state-aware: **Split** opens the picker, **Show split** restores the whole parked Secondary tree, **Hide split** parks every visible Secondary leaf at once while preserving the tree logically. Clicking a parked tab's main area still makes it Main. Clicking a *visible* Secondary tab's entry in the global tab strip focuses it in place; it does not promote it to Main.

A focused Secondary tile keeps Close directly on the header. Infrequent pane actions — **Split right**, **Split down**, **Make main**, and **Hide from split** — live in the shared workspace tab menu, opened from the header **Pane actions** (`…`) control or from the tab-strip context menu. Those two entry points use the same action list and handlers; there is no second tile-specific menu. A separate **Hide from split** action parks just that one leaf's logical tab (keeps it open, removes it from the tree) without closing it — distinct from the global **Hide split** button, which parks every leaf but keeps the whole tree intact for **Show split** to restore later.

## Workspace / tab visual contract

Workspace tabs should feel like application/document tabs, not browser chrome pasted into the page.

Stacked: one main/visible tab (`mainTabId == focusedTabId`). Non-PDF and cold-parked tabs are unmounted. Up to three PDFs displaced by ordinary tab switching may remain warm-suspended in the hidden parking host. Main tile chrome is visually transparent.

Tiled: Main occupies the left master column; the Secondary region holds the recursive tree of one or more Secondary leaves. `focusedTabId` may differ from `mainTabId` and may identify any visible leaf, at any tree depth. The right details panel follows the focused tile. Browser URL, document title, sidebar, and History stay with Main, no matter how deep the focused Secondary leaf is nested. A saved Work title renames each tab on that Work and, when Main shows it, the document.

Each page in a split keeps the page margin on all sides of its pane. The PDF, the Research Graph and a Folder with its tree reach the pane border.

Tiled pane headers are intentionally restrained. Secondary: drag grip, route/entity icon, title, **Pane actions** (`…`), Close. Main: icon and title only — no grip, Split, Make main, or Close. Main is identified by a persistent structural marker (`.prks-tile--main`) plus an accessible “Main pane: …” label, not a textual badge or a colored accent edge. Focus (`.prks-tile--focused`) is communicated purely by a header/surface highlight (`.prks-tile--focused .prks-tile-header`), never a pane-accent stripe, glow, or border — the focused pane's header is the one and only focus signal. When Main is also focused, both treatments combine without stacking heavy outlines.

| State | Visual |
| --- | --- |
| Main tab | Quiet selected grammar: `--surface-selected`, semibold title — not a purple outline or accent underline |
| Tiled Main pane | Structural marker + accessible Main label; no accent edge |
| Tiled secondary tab | Visible as a tile, not visually equal to main |
| Focused secondary tile | Subtle header `--surface-selected` highlight; does not imply promotion to main; no pane ring/glow |
| Parked / open tab | Normal tab-strip state; tile-capable parked tabs show a quiet Split action |
| Dirty / queued / syncing / error | Small semantic state marker (icon + not color alone) |

Main is not the same state as focus. Main owns the browser route. Focus marks the tile that receives pointer/keyboard and the right panel. A focused Secondary keeps its split marker and must not reuse Main’s selected surface treatment as if it were the Main tab.

## Workspace interaction invariants

Tab strip: one row, fixed height, titles ellipsize. While all tabs fit, each has its full width with Split and Close in the row. When they do not fit and the window has a mouse, tabs get narrower first: Main keeps room for 12 characters and Close, and other tabs keep an icon and a few words. Close of a narrow tab lies over the end of its title on hover or focus. Its Split shows with keyboard focus and is in the tab menu, because over a narrow tab it would take the clicks that open the tab. Touch screens keep the full width and 44 px controls. Overflow scrolls horizontally; Main (and focused Secondary) are revealed when they change. A compact overflow menu lists open tabs with Main/Split markers when the strip overflows.

A tab that opens in the background gets the name of its record at once, from a read of the record, and not only when it is first shown. A general name such as "Work" stays only while the name is unknown. The Workspace overview names each page by its title and its kind; it never shows an address.

At 720 px and below, the shell never has room for two panes, so nothing offers a split: not the strip, not a tab, not a menu and not the palette. The strip then holds Main, the overflow menu and New tab. The overflow menu is always there and also holds **Workspace overview** and **Saved workspaces**.

Tab context menu (user copy only: Split view):

- Parked: Make main, Open in split view (if tile-capable), Close, Close other tabs, Close tabs to the right
- Secondary: Focus (if not already focused), Make main, Split right, Split down, Hide from split, Close
- Main: Open another tab in split view, Close, Close other tabs, Close tabs to the right
- Every tab also: **Reopen closed tab**, disabled while there is none

A middle click on a tab closes it. **Reopen closed tab** is also in the overflow menu and in the palette. It brings back the last closed tab at its old place in the strip, with its history and scroll places, and shows it. An action that closes several tabs at once shows "N tabs closed." with **Undo** below the strip; Undo brings back all of them, and the panes when the layout did not change since. The message stays while its button has the focus. PRKS keeps the last ten closes until the page reloads. A close that a leave guard refuses adds nothing to this list.

Split right / Split down open the same split picker used by the global Split button, scoped to that specific focused leaf (`{ targetLeafTabId, axis, placement: 'second' }`); selecting an already-open (often parked) tab reuses it rather than duplicating it. Both actions are disabled with an explanation once the visible-pane cap is reached: "Maximum of 4 visible panes. Close or hide a pane to split again." Ordinary New Tab is unaffected by the cap — it always creates a parked tab.

Generic "Open in split view" (parked tab strip/context menu, `target:'tile'` navigation, Alt-click) is additive: it never evicts an existing Secondary pane. There is no user-facing "Replace split pane" operation. Default placement: no Secondary tree yet → the new tab becomes the bare Secondary leaf; exactly one Secondary leaf B → split B right with the new tab (B stays first, new tab second/focused); a recursive tree with a focused Secondary leaf B → split B right with the new tab. A recursive tree with no focused Secondary leaf is ambiguous and the system never guesses an arbitrary leaf deep in the tree — this generic entry point fails closed (no new logical tab, no tree mutation, no mount, no paint, no leave check) and announces that an explicit Split right/down from a specific focused leaf is required. The same pane-cap check applies: at 4 visible panes, generic split placement fails closed with the cap explanation instead of silently falling back to opening a parked tab. Ordinary New Tab is a distinct operation, unaffected by the cap or by split-placement ambiguity — it always creates a parked tab.

Close: parked closes that tab; a Secondary leaf's close removes it and normalizes the tree (redundant split nodes collapse; if it was the last leaf, the whole Secondary region disappears and the view returns to stacked) — it never touches Main or any other leaf's runtime; Main close promotes the first surviving Secondary leaf (in deterministic tree order) or, absent one, the right neighbor, then left, then Home. Promoting a Secondary leaf into Main's position removes only that one leaf from the tree and normalizes it; every other surviving Secondary leaf keeps its tree position, mounted state, and runtime untouched. Never flash Home while a successor exists. Leave guards apply before any close or hide; a rejected leave changes nothing (no partial tree/DOM mutation).

Ordinary global-tab switching warm-suspends an eligible PDF Work by moving its existing TabContext root into `#prks-tab-warm-parking`. Resume moves that same root into its visible tile, preserves viewer/editor state, requests a container resize only, and performs no route render or Work/PDF fetch. A Work in metadata-edit mode is not eligible: after leave approval it cold-unmounts so TabContext teardown discards the runtime draft. The warm cache uses deterministic LRU eviction with at most three parked PDF contexts. Explicit hide, narrow fallback, close/batch close, and teardown remain cold lifecycle operations; non-PDF pages never enter the warm cache. Warm state is ephemeral and is not workspace persistence.

Hide from split (local, per-leaf) removes that one leaf from the tree and normalizes it, but keeps its logical tab open and parked — distinct from Close (which destroys the tab) and from the global Hide split (which parks every visible leaf at once but keeps the entire tree intact, restorable via Show split).

Focus after a leaf disappears (close, local hide, or narrow fallback) moves only when that leaf owned focus. It then prefers the closest surviving sibling in the locally-collapsed subtree; otherwise the nearest remaining leaf in deterministic depth-first tree order; otherwise Main. Stacked mode, including a hidden split, keeps focus on Main.

Focus restoration after close / hide / split / Make main / narrow fallback prefers the resulting focused tile, else that tab’s activation control. Do not leave DOM focus on a destroyed node. Pointer or keyboard entering a tile focuses it without promoting Main or changing the URL.

Split control: **Split** (no leaf), **Show split** (tree exists but is parked/hidden), **Hide split** (tree visually tiled). Narrow fallback must not show Hide split; it explains that split needs a wider window. A split always fits above the small-screen width (900px), also beside a page with the Details panel, because a visible split reduces the sidebar to its rail and makes Details an overlay. On a small screen it needs a workspace wider than 720px. A split that does not fit changes no layout: the page opens in an ordinary parked tab with its own title, a notice says why, and the next page is a normal single pane. The width is checked before the placement and the pane cap: a parked tab needs neither. A link to a record gives its title in `data-prks-record-title`, so a tab that has not loaded yet has a name; Work cards do. A split that was visible before the window became narrow is kept and comes back with the width. The global Split button only ever controls whether the Secondary region as a whole exists/is visible — it never adds another pane; adding panes is always a local Split right/down action on a specific focused leaf.

Tile chrome exists only in tiled mode. Headers keep a stable height. Loading and errors stay inside the route root; the tile shell/header is not torn down. The Work Notes divider (`.work-split-handle`) keeps its nested-content grip and sizing behavior; hover, drag, and keyboard-focus strength match the workspace splitter’s thin-grip / obvious-when-interacting language.

Work notes layout follows that Work’s tile/container width, not a global viewport class that would restyle the other tile.

Tiling:

- main/master tile owns the left column; the Secondary region holds a recursive tree of one or more tiles
- the root Main/Secondary split is directly resizable (default ~58/42); every internal Secondary split node has its own independent, locally-scoped ratio (default 0.5)
- a thin `.prks-splitter` divider separates every pair of adjacent tiles/regions (root and nested alike); no heavy card shadow around any tile
- stacked mode has no visible tile chrome, and no separator
- at most 4 TabContexts are ever mounted at once (1 Main + 3 Secondary); the cap is enforced predictably (see below), not silently

## Main/Secondary divider

The root split between Main and Secondary is workspace-owned canonical preference: one normalized ratio (`mainSplitRatio`, default `0.58`, meaning Main width / usable split width, usable width excluding the separator track). Workspace Persistence v1 stores that preferred ratio (and each nested split node's preferred ratio) in browser `localStorage`. Constrained/effective ratios applied by ResizeObserver are not stored. The preference follows workspace *roles*, not tab identity — Make Main, adding/removing Secondary panes, Hide/Show split, and the narrow responsive fallback all preserve the current ratio unchanged.

Divider contract:

- 1px normal separator (`.prks-splitter.prks-splitter--vertical`); a substantially wider invisible pointer hit target via `::after`; `z-index: var(--z-panel)` so the separator stays above adjacent tiles (tiles use `isolation: isolate` so Notes drawer / PDF overlays cannot escape over sibling dividers)
- idle: 1px track with a short neutral centre grip (`::before`); hover / active drag: the grip turns accent without changing the grid track; keyboard focus: the same grip plus a clear `:focus-visible` outline
- on touch screens (`any-pointer: coarse`) the centre grip alone takes a 44 px cross-axis hit area; the rest of the edge stays narrow so controls near it stay reachable. The Work Notes divider gets the same centre hit area
- a drag keeps the offset between the pointer and the track edge, so grabbing the grip off-centre does not jump the split
- do not make the divider visually thick just to make it draggable; the visual indicator must not shift pane geometry
- pointer drag uses `setPointerCapture()` so dragging stays stable while the pointer crosses tile content (PDF viewer, notes editor, buttons)
- `role="separator"`, `tabindex="0"`, `aria-orientation="vertical"`, `aria-valuemin`/`aria-valuemax`/`aria-valuenow`/`aria-valuetext` (whole percentages) kept current on every resize
- keyboard: Left/Right resize by a small step, Shift+Left/Right by a larger step, Home/End jump to the dynamic min/max allowed width, double-click resets to default with a live-region announcement
- Main/Secondary each have one centralized minimum pixel width; the ratio is clamped against those minimums recomputed from the *measured* canvas width, not a fixed 0.25–0.75 band
- resizing is layout-only: it never mounts/unmounts a TabContext, never re-renders a route, and never triggers a leave guard; the canonical ratio updates without a full workspace repaint, and the DOM applies the resulting exact pixel width/height via a CSS custom property
- rendered only when split view is actually visible (never in stacked/narrow-fallback mode)

## Nested Secondary split dividers

Every internal Secondary split node (`type: "split"`, `axis: "left-right" | "top-bottom"`) gets its own separator, sharing the root divider's exact mechanics and visual language — there is one separator implementation, not two:

- `left-right` splits get a vertical `.prks-splitter--vertical` divider (col-resize cursor); `top-bottom` splits get a horizontal `.prks-splitter--horizontal` divider (row-resize cursor)
- `role="separator"`, `tabindex="0"`, `aria-orientation`, `aria-valuemin`/`aria-valuemax`/`aria-valuenow`/`aria-valuetext` kept current on every resize; keyed by that split node's own stable ID (`data-prks-split-id`)
- keyboard: the axis-appropriate arrow keys resize by a small step, Shift+arrow by a larger step, Home/End jump to that split's own dynamic min/max, double-click resets that one split to 0.5 (not the root's 58/42) with a live-region announcement
- each split node's minimum sizes are centralized constants (`PRKS_NESTED_MIN_WIDTH_PX` / `PRKS_NESTED_MIN_HEIGHT_PX`) and are measured against that split's own container, never the window or workspace root; both children of a nested split share the same minimum (no Main/Secondary role distinction inside Secondary)
- if a split's container becomes too small to honor both children's minimums, its ratio clamps safely to that split's own midpoint rather than producing a negative/overflowing pane — this is expected, container-local behavior, not an error
- dragging or keyboard-resizing one split node never touches the root `mainSplitRatio` or any other split node's ratio; it never mounts/unmounts a TabContext, re-renders a route, or triggers a leave guard
- nested ratios are canonical user preference, exactly like the root ratio; Workspace Persistence v1 stores the preferred value, not a temporarily constrained effective ratio

## Recursive Secondary tree

`secondaryTree` is `null` (no Secondary), a bare `{ type: "leaf", tabId }` (exactly one Secondary tab — the common case), or a `{ type: "split", id, axis, ratio, first, second }` node whose `first`/`second` children are themselves leaves or splits. Split-node IDs are stable per-runtime keys (DOM reuse, resize ownership, focus, targeted mutation) — never array index, DOM position, or a child's tab ID. They are in-memory only; Workspace Persistence v1 stores topology, axis, preferred ratio, and leaf tab IDs, then assigns fresh split-node IDs on restore.

A recursive DOM renderer mounts exactly one stable host per visible leaf (keyed by `tabId`) and one split container + separator per split node (keyed by `split.id`), reconciling rather than rebuilding: an unrelated leaf's host and TabContext survive any sibling being split, closed, hidden, resized, or promoted to Main elsewhere in the tree. Removing a leaf normalizes the tree — a split node left with only one child is replaced by that child, repeated upward as needed — so the tree never carries a redundant single-child split node.

## Workspace drag and drop

Drag is an alternate input path for the same canonical workflows above (reorder, split placement, pane move, hide/park) — never a parallel layout model, never persisted, never canonical state. Production sensors use Atlassian Pragmatic Drag and Drop (HTML5 DnD) in `frontend-app/src/workspace-dnd/`, bound by the Vue WorkspaceShell; PRKS owns drop-intent resolution and commits through the same state APIs the menus already use. Classic `workspace-drag.js` retains pure edge/reorder geometry helpers and the cancel/init window contract only.

Interaction contract:

- **Global tab drag = reorder.** Any tab (Main, visible Secondary, or parked) dragged along the workspace tab bar only reorders `state.tabs`; it never changes `mainTabId`, `focusedTabId`, `secondaryTree`, mounted contexts, or the URL. Dragging a visible Secondary's *global tab* onto another pane's edge, however, repositions its existing leaf (see below) — a global tab still carries pane identity, it does not fork into a duplicate.
- **Parked tab → Secondary edge = split left/right/above/below.** Dropping a parked, tile-eligible tab on one of a Secondary leaf's four edge bands inserts it as a new sibling on that side, reusing its existing logical tab ID (never a duplicate tab, never a second mount).
- **Parked tab → empty Secondary region = create the first Secondary.** Offered only while `secondaryTree` is `null`; equivalent to "Open in split view", not a pointless nested split.
- **Secondary grip → Secondary edge = move pane.** Dragging a visible pane's header grip onto another leaf's edge repositions its existing leaf via one atomic tree transaction (`moveLeafRelativeToTarget`). This is spatial repositioning only — it is explicitly *not* a leave operation, so it never runs PDF leave confirmation or a Notes flush-for-unmount, and it never remounts the moved pane or any unrelated pane.
- **Secondary grip → tab bar = park.** Dragging a pane's grip onto the tab strip removes that leaf from `secondaryTree`, normalizes the tree, and unmounts its TabContext — exactly "Hide from split", so it does require leave preflight; a rejected leave leaves the tree, tab order, and focus completely unchanged.
- **Main is never spatially draggable.** Main's global tab can still be reordered in the tab bar, but it can never be dropped into the Secondary tree; **Make main** remains the only way to change Main ownership.
- **Self-drop is invalid.** A pane dragged over its own edge offers no target and mutates nothing.
- **The pane cap blocks additions, not moves.** At 4 visible panes, dropping a *new* parked tab into the Secondary tree is unavailable (no highlight, capped-explanation announcement); repositioning an already-visible pane remains allowed at the cap.
- **Route eligibility is checked live and re-checked at commit.** Only tile-capable routes may become new Secondary leaves; the state API is the final authority regardless of what the drag preview offered.
- **No spatial pane drag while stacked/narrow-fallback** — only tab-bar reordering remains available at that width. An active spatial drag is cancelled *before* a live wide→narrow transition mutates layout, not after.

Visual states (all restrained, flat/square — no heavy shadows or cards beyond what non-drag menus already use):

- **Drag source**: stays visible, dimmed (`.is-drag-source`, `opacity: 0.5`) — layout changes only on a committed drop, never mid-drag.
- **Drag preview**: a small floating chip (icon + truncated title) that follows the pointer (`.prks-drag-preview`); it never clones an entire pane and never intercepts pointer events.
- **Insertion marker**: a narrow accent bar between two tabs in the strip, positioned by tab-midpoint geometry, recomputed live during tab-strip autoscroll so it never goes stale while the strip scrolls under a stationary pointer.
- **Secondary edge overlay**: a translucent, accent-bordered rectangle sized to the resulting pane region (`.prks-drag-edge-overlay`) for a valid target; a dimmed neutral variant (`.is-invalid`) for a capped/ineligible target — never a highlight across the whole pane.
- **Empty-Secondary overlay**: a dashed accent rectangle labeled "Open in split view", shown only while `secondaryTree` is `null`.
- **Park target**: the tab bar gets an inset accent outline (`.is-drop-target-park`) only while dragging a pane by its grip.
- No drop-zone chrome of any kind exists outside an active, eligible drag.

Lifecycle: one idempotent session end tears down the preview element, every overlay/marker, source styling, and the body drag class — safe to call more than once. `cancel()` (exported as `prksWorkspaceCancelActiveDrag`) runs that same cleanup and leaves canonical state completely untouched; it fires on Escape, native drag cancel/empty drop targets, window blur, source-element removal, and is also called defensively (and harmlessly, when nothing is active) by `workspace-tiling.js` right before a real narrow/wide transition and by the Vue shell before pruning a live drag source. HTML5 drag arming replaces the old pointer-threshold/click-suppression controller; cancelled or incomplete gestures must not swallow the user's next intentional click or block tab/pane context menus.
