# PRKS design language

PRKS is a dense, calm, utilitarian research workspace. It should feel closer to a native research/database application than a consumer website. Information hierarchy comes from typography, spacing, borders, selection and restrained color—not decorative surfaces.

Core visual attributes: dense, structured, flat, square, quiet, precise, information-first, desktop-app-like, still usable on narrow/mobile PWA layouts.

This document is the authoritative visual and interaction contract for every future PRKS UI change.

---

## Purpose and authority

This file exists so UI work does not invent a second look, a second button family, or a second status language.

It governs:

- `frontend/css/style.css` (the only runtime stylesheet)
- `frontend/index.html` and first-party `frontend/js/` templates
- `tests/browser/design_system.html` (the production-class visual reference)
- browser/PWA chrome that carries the application accent (`manifest.webmanifest`, `theme-color`)

It does not govern:

- EmbedPDF rendering, selection, or annotation mechanics
- EasyMDE/CodeMirror editor internals beyond the PRKS-owned chrome around them
- Cytoscape graph node/edge palettes (domain visualization)
- illustrated logo/icon artwork

### Precedence

```text
user requirements
    ↓
DESIGN.md
    ↓
existing canonical PRKS primitives
    ↓
feature-specific requirements
    ↓
generic design skill/advice
```

A generic Agent Skill (including frontend-design advice) may critique composition, accessibility, and polish. It must not override this document. It must not independently:

- replace Inter
- change the application accent
- introduce rounded cards
- increase whitespace substantially
- add gradients
- add decorative shadows
- create marketing-site hero layouts
- turn every section into a card

`DESIGN.md` wins.

### Approving a new component

Any future feature that needs a genuinely new primitive must:

1. Confirm an existing primitive cannot express it.
2. Define the semantic need.
3. Update this document.
4. Add the primitive to `tests/browser/design_system.html`.
5. Then use it in production.

Do not create a new button, card, tab, status, or dialog style inside a feature file first. This is especially important for upcoming workspace tabs, tiling, splitters, and PWA offline/sync UI.

Exceptions must be documented in [Documented exceptions](#documented-exceptions) rather than silently invented.

---

## Design principles

### Information first

Visual treatment must improve scanning and comprehension. Density is a feature. Do not sacrifice information for screenshot cleanliness.

### Dense but not cramped

PRKS may expose more information than a consumer app. Spacing follows the 4px rhythm. Similar relationships use the same gap. Do not interpret “design system” as larger controls or more whitespace everywhere.

### Structure over decoration

Borders, typography, and alignment establish hierarchy before backgrounds or shadows. Surfaces are flat. Corners are square. Shadows are absent unless a documented overlay exception exists.

### One interaction means one visual pattern

The same semantic action looks the same across pages. A primary save, a secondary cancel, a ghost chrome control, and a destructive delete are four patterns—not a new family per feature.

### Stable under resizing

Components respond to their available container, especially in preparation for future tiled workspace tabs. A Work page inside a 600px tile must behave like a 600px container even if the monitor is 1920px wide.

### State must be visible

Saving, offline, queued, error, and similar operational states may never rely on color alone. Icon + text when the state matters.

### Accessibility is part of the design system

Focus, keyboard behavior, reduced motion, and touch-target requirements are design rules, not optional cleanup.

### Do not hide actions unnecessarily

Desktop research applications benefit from discoverability. Keep primary and common actions visible. Overflow menus are for rare, dangerous, advanced, or contextual secondary operations—not for making the chrome look empty.

### Playlists

Keep item counts separate from titles and preserve the order of the videos. A playlist has no Details panel: its header holds Edit and Done, and the description and the original playlist URL stand under the name. The ? button beside the title of the list says what a playlist is. Save and Done both write the playlist fields; Cancel is the way to drop them. Membership, order and Work title changes have their own actions and are saved at once, so Done never asks about them. In narrow panes, put those controls below the video title so an inline rename can use the same width as the title. Keep the remove action apart from the rename and cancel controls. With three or more videos, Move to position moves a video in one step. Up to ten videos show numbered destinations; longer lists use a number field with Earlier and Later steppers and a Move button. After any move, focus stays on the moved video's control.

### People and profiles

People index rows prioritize identity, lifespan, short biography, roles, and Person Group classification over external-reference completeness. Person profiles present research content and library relationships before maintenance controls. Linked-file relationship editing belongs in the Linked files section; show the person’s name and counts above Edit profile, with Template and Graph side by side. Keep Merge and Delete behind a labeled disclosure. When linked files prevent deletion, explain why beside the disabled button. The profile form ends with its own Save and Cancel, so Details shows no Done beside it. Opening the editor directly or applying a template closes the mobile drawer and moves focus to First name in the same profile. Keep focus in the template dialog if validation fails. `Merge into…` needs a connection: it previews what moves to the Person kept, and a confirmed merge opens that Person. Person Group relationships are canonical route anchors. Profile edit presentation may group fields for scanning, but Person persistence and template formats remain unchanged.

In People and Groups, names take priority over dates and counts. Wrap dates or names when needed. Group links keep their own touch targets. The Group tree shows member and subgroup counts with labeled icons. A search counts direct hits only, even when the tree shows relatives for context. Enter opens one unambiguous result. Escape clears the query and restores the previous expansion state.

Manage members focuses person search. Picking a person focuses Add for explicit confirmation. Removing a member requires confirmation and leaves the profile intact.

In Edit profile, choose an existing group by tapping a result or using the arrow keys and Enter. Hide groups already on the draft. Removing a group makes it available again. Add can create a new top-level group immediately. Save profile commits membership changes.

Edit group gives way to its form and focuses the name field; Save or Cancel brings the button and the focus back. When Edit cannot open, the reason stands under the group’s name. Clearing the parent makes the group top-level on Save. Keep the parent, name and description in the same draft.

Person profile editing survives global right-panel ownership changes while its Person TabContext remains live. Its draft and selected Groups belong only to that TabContext; another Person context can never read or mutate them.

Person profile and Work metadata drafts are runtime-only TabContext state, never workspace persistence. Focus changes between simultaneously mounted contexts preserve those drafts and do not prompt. Route replacement, unmount, parking, and destruction preflight dirty drafts through `prksTabLeave`; rejected leave preserves route, tab order, Main/Secondary topology, focus, draft state, and editor DOM as one atomic no-op. Batch lifecycle operations finish every affected preflight before changing workspace state. Focusing a visible pane does not. The Playlist edit form follows the same rules: its draft is dirty while it differs from what Edit opened on and no Save of it is in flight, and its own Cancel and Save end the session without asking. A pressed Save or Done outlives in-app leave until its write is queued; only the form's Cancel abandons it, and the browser leave warning holds until the write is queued. An open PDF annotation comment popup whose text differs from the saved comment follows the same rule: in-app leave asks, and its own Cancel and Save comment are not guarded. Research Project overview, question and link editors follow the same rule: a draft that differs from what its editor opened on, with no Save in flight, asks on in-app leave. When a merge or a delete in another place removes the Project, link or question of a dirty editor, the page keeps the draft and lists it under `Unsaved changes to removed items` with its text, `Copy text` and quiet-danger `Discard` (destructive confirm). The draft stays guarded until it is discarded. It never changes the link that a merge kept. A Passage title draft (Work panel) follows the same rule: a title that differs from what Edit opened on asks on in-app leave, also while another pane has the Work panel. When another place deletes its Passage, the Work panel keeps the title with `Copy text` and quiet-danger `Discard` (destructive confirm), and it stays guarded until it is discarded. A reload or tab close cannot be preflighted: while any of these drafts, a Processing card with unsaved edits, or a create dialog with changed fields is dirty, the page asks for the browser's own leave warning (`src/lifecycle/page-leave-guard.ts`), and nothing is kept across the reload.

Work Edit metadata has one `Save` button in its sticky footer, beside Close. It saves every section that holds an unsaved edit, each section as its own transaction. Ctrl/Cmd+S and Ctrl/Cmd+Enter anywhere in the editor press it. A section whose fields differ from what the session last saved reads `Unsaved changes`, never `All changes synced`. A video's source URL keeps its own `Save video source`, because it replaces which video the file is.

**Edit metadata conflicts** use one comparison in Identity, Progress, Video source and Bibliographic details. Keep the device value first and the server value second, each beside its own action. Stack them when the panel is too narrow for two columns. Label bounded previews and retain the original discard-only state when reapplying is unavailable. Details owns scrolling so the footer stays reachable. Its count button moves focus through unresolved fields in panel order without resolving them.

On group detail, each subgroup opens directly. The member count moves focus to the membership controls in the same pane without changing modes.

Person Groups are classification entities. Group detail presents description, hierarchy, and membership as primary content. Metadata editing and membership management are separate modes; add/remove membership belongs in Members, and Edit group stands in the page header. The page has no Details panel. The line under the name shows the parent group as a link, or “Top-level group”; the way to the list is the back link. A filtered Group tree is automatically expanded for hierarchy context and exposes no misleading collapse controls. Group-library live runtime belongs to its rendered root, never a `window` singleton.

---

## Identity to preserve

Keep:

- Inter
- purple UI accent (`--accent: #6d6cf7` in light)
- thin 1px borders
- flat surfaces
- square corners
- minimal/no shadows
- Lucide icons
- left application navigation (250px desktop baseline)
- top command ribbon
- contextual right panel
- light / dark / system themes
- compact controls
- container-aware layouts where already present

Avoid:

- large rounded cards
- glassmorphism
- gradients
- floating decorative panels
- large drop shadows
- huge page titles
- oversized whitespace
- pill-shaped controls everywhere
- marketing-site layout conventions
- emoji as UI icons

---

## Brand mark versus application accent

The illustrated PRKS logo/icon may retain its existing multi-color / blue / turquoise / yellow artwork. That does **not** mean blue is the application interaction accent. Do not recolor the multi-color application icon to make it monochrome.

Canonical application accent:

```css
--accent: #6d6cf7;
```

Light/dark variants may differ for contrast (dark uses a lighter accent). Brand illustration colors stay on the logo. Application accent is used for:

- active navigation
- focus rings
- primary actions
- selected controls
- links where appropriate
- browser / PWA theme chrome (`theme-color`, `manifest.webmanifest` `theme_color`)

`theme_color` must match the documented application accent, not a logo-illustration blue.

---

## Semantic token system

Do not introduce a second competing theme system. Tokens live in `frontend/css/style.css` `:root`. Keep existing good names. Semantic completeness, not token-name verbosity: do not rename `--accent` to `--prks-color-interactive-brand-primary`.

All primitives derive colors from these tokens. A component is incorrect if it needs an unrelated hardcoded light and dark palette when a token could represent its meaning.

### Surfaces

| Token | Meaning |
| --- | --- |
| `--bg-color` | Application canvas |
| `--surface` | Normal chrome / panel / card surface |
| `--surface-muted` | Subtle controls / secondary grouping |
| `--surface-inset` | Editors / input-like recessed regions |
| `--surface-selected` | Selected or focused list / navigation state |
| `--panel-bg` | Details panel beside the page |
| `--nav-bg`, `--nav-hover`, `--nav-selected` | Application navigation and its states: sidebar, rail, phone bar and More drawer |
| `--nav-text`, `--nav-text-secondary`, `--nav-text-tertiary`, `--nav-border`, `--nav-focus-ring` | Text, lines and focus on the navigation |

Do not create arbitrary page-specific grays when one of these meanings applies. `--card-bg` remains an alias of `--surface`.

### Text

| Token | Role |
| --- | --- |
| `--text-primary` | Titles, important values, normal reading text |
| `--text-secondary` | Metadata, explanatory text |
| `--text-tertiary` | Low-priority labels, timestamps, section labels |
| `--text-inverse` | Text over strong accent or danger surfaces |
| `--text-danger` | Destructive copy |
| `--text-success` | Success copy (alias; use with icon, not color alone) |
| `--text-warning` | Warning copy (alias; use with icon, not color alone) |

Do not use opacity hacks to manufacture a fourth hierarchy.

### Interaction colors

| Token | Role |
| --- | --- |
| `--accent` | Primary interaction: fills, borders, focus, icons |
| `--accent-text` | Accent-colored text on surfaces; it MUST keep 4.5:1 text contrast in both themes. `--accent` itself is never a text color. A link that no other rule colours has it |
| `--accent-hover` | Hover of accent |
| `--accent-strong` / `--accent-strong-hover` | Primary action fill under `--text-inverse`; it MUST keep 4.5:1 text contrast in both themes |
| `--accent-soft` | Soft accent fill |
| `--danger` / `--danger-soft` | Destructive |
| `--success` / `--success-soft` | Success |
| `--warning` / `--warning-soft` | Warning |
| `--info` / `--info-soft` | Informational |

Matching border/text tokens exist only where theme contrast requires separate values.

Domain-specific colors are allowed for Progress states, document types, user-selected tag colors, and graph semantic categories. Those are data semantics, not general UI colors. Do not force them into the generic accent palette.

### Borders and focus

```css
--border
--border-strong
--focus-ring
```

Default component outline is a 1px border.

Focus-visible contract:

```css
outline: 2px solid var(--focus-ring);
outline-offset: 2px;
```

One base rule in `style.css` gives every focusable element this outline. A component changes only the offset, and only where a scrolling or clipping parent would cut the outline. A field shell draws the outline around the whole field. All interactive primitives must expose equivalent keyboard focus. Do not implement focus solely as a subtle background change.

### Selected / current state

Selected and current-route states are **quiet**: obvious in dense chrome, never a loud full-purple outline, outer ring, glow, or persistent accent stripe/underline.

Shared grammar (lists, trees, cards, nav, workspace tabs, palette, filters, Settings nav, segmented controls, Graph find results, Workspace Overview):

| Cue | Role |
| --- | --- |
| `--surface-selected` fill | Primary selected surface |
| Optional `1px` `--border-strong` (cards/rows that already border) | Neutral perimeter — not `--accent` |
| Font weight / structural marker / `aria-current` / `aria-selected` | Non-color cue (a11y) |

Do **not**:

- Use `box-shadow: 0 0 0 Npx var(--accent)` (or double border + ring) as the selected look
- Paint a full `border-color: var(--accent)` outline around large selected cards/rows as the primary signal
- Use persistent purple inset edges (`inset 3px 0 0` / bottom accent underlines) for selected/current chrome
- Rely on accent text color alone for current nav
- Conflate keyboard `:focus-visible` (2px `--focus-ring` outline) with selected/current chrome

Purple `--accent` / `--focus-ring` is reserved for keyboard focus and for domain grammar that is not “selected object” chrome (doc-type menu left edge, tag accent chips). Drag drop-target previews may use a temporary accent stroke; that is transient feedback, not persistent selected state.

### Square geometry

```css
--radius-sm: 0;
--radius-md: 0;
--radius-lg: 0;
--radius-round: 999px;
```

`--radius-round` is permitted only for geometry that is semantically circular: avatar, status dot, radio-like indicator, true circular icon.

Do not use it for button, card, input, dialog, tag, badge, toolbar, keyboard hint, or code chip.

### Shadows

```css
--shadow-sm: none;
--shadow-md: none;
```

PRKS remains predominantly shadowless. Communicate hierarchy with border, surface difference, and spacing. A future exceptional overlay shadow must be documented here before use.

### Spacing

4px rhythm:

```css
--space-xs: 4px;
--space-sm: 8px;
--space-md: 12px;
--space-lg: 16px;
--space-xl: 20px;
--space-2xl: 24px;
--space-3xl: 32px;
```

Normal component and layout spacing comes from this set. Prefer the nearest token over static 6/10/14/18px. Exceptions are allowed for geometry that is not spacing (for example an icon’s pixel dimensions).

### Typography

```css
--font-family: "Inter", sans-serif;

--text-2xs: 0.68rem;
--text-xs:  0.75rem;
--text-sm:  0.82rem;
--text-md:  0.88rem;
--text-lg:  1rem;
--text-xl:  1.15rem;
--text-2xl: 1.5rem;

--weight-normal: 400;
--weight-medium: 500;
--weight-semibold: 600;
--weight-bold: 700;

--line-compact: 1.2;
--line-normal: 1.4;
--line-reading: 1.55;
```

Do not make every exact legacy font size a token. Migrate 0.72 / 0.78 / 0.80 / 0.85 / 0.86 / 0.90 / 0.95 to the closest intended role.

Typography exceptions (not forced onto the UI scale): Markdown content, PDF viewer internals, generated or document-specific typography, necessary third-party editor internals.

### Type hierarchy

| Role | Size | Weight |
| --- | --- | --- |
| App / brand | compact (`text-lg` title, `text-2xs` caption) | 700 / 400 |
| Page title | `text-xl` | 700 |
| Section title | `text-lg` | 600–700 |
| Card / list title | `text-md` or `text-lg` | 600 |
| Normal UI copy | `text-md` | 400 |
| Metadata | `text-sm` | 400, secondary |
| Labels | `text-xs` | 600 |

Do not use huge headings. Uppercase is reserved for genuine categorization / section labels (sidebar sections). Do not uppercase normal field labels for decoration.

### Control sizing

```css
--control-height-sm: 28px;
--control-height-md: 32px;
--control-height-lg: 36px;

--icon-sm: 14px;
--icon-md: 16px;
--icon-lg: 18px;
--icon-xl: 20px;
```

Most PRKS controls use 32px on desktop, 28px dense/small, 36px primary/global chrome. Do not create arbitrary 31/34/38px families. Touch / mobile layouts may increase interactive target area without making desktop permanently oversized.

### Motion

```css
--duration-fast: 120ms;
--duration-normal: 200ms;
--ease-standard: ease
--ease-out-soft: cubic-bezier(0.33, 1, 0.68, 1)
```

Use motion for hover/focus color, small press state, modal appearance, and panel disclosure.

Avoid large slide animations, spring/bounce, and content flying across the screen. Decorative movement stays inside its picture, never moves content or controls, can be stopped, and stands still with reduced motion.

All animation must respect the setting **Settings → General → Animations** (System, On, Reduced). System follows `prefers-reduced-motion: reduce`. A switch below it hides the "Stop animations" button of moving pictures (`PrksPictureState`). Vue code reads `animationsReduced` from `frontend-app/src/motion.ts`, classic scripts and the PDF viewer call `window.prksAnimationsReduced()`; with reduced motion a scripted scroll or zoom goes to its end place at once. CSS uses the block "Reduced motion" in `style.css`. No functionality may depend on animation finishing.

---

## Canonical component vocabulary

Vanilla HTML/CSS/JS only. No component framework. Classes are the API.

### Layout primitives

A very small set, only to replace repeated static inline flex layout. Not a utility framework.

| Class | Role |
| --- | --- |
| `.prks-stack` | Vertical stack; `--stack-gap` defaults to `--space-md` |
| `.prks-cluster` | Wrapping horizontal cluster; `--cluster-gap` defaults to `--space-sm` |
| `.prks-row` | Non-wrapping horizontal row, centered on the cross axis |
| `.prks-spacer` | Flex grow spacer |

If a layout is specific to one real component, give that component a meaningful class instead.

### Buttons

```text
.prks-btn
.prks-btn--primary
.prks-btn--secondary
.prks-btn--ghost
.prks-btn--danger
.prks-btn--quiet-danger
.prks-btn--sm
.prks-btn--md
.prks-btn--lg
.prks-btn--icon
```

| Variant | When |
| --- | --- |
| Primary | The single strongest action in a local action group |
| Secondary | Normal explicit action |
| Ghost | Low-priority / chrome action |
| Danger | Destructive action |
| Quiet danger | Destructive action that stays visually subordinate to everyday actions |

Rules:

- no component-level default `width: 100%`; the surrounding layout owns width
- all variants use the same sizing, type, and focus rules
- icon + label spacing is identical everywhere
- disabled treatment is identical
- one primary per local action group

Legacy visual families (`ribbon-btn` as a generic gray button, `add-new-btn`, `form-actions__btn`, `create-entity-btn`, `btn-danger-outline`) are retired. Appearance comes from `.prks-btn` + a semantic variant. `ribbon-btn` may remain only on top-ribbon commands as a structural modifier for icon/label fitting. `ribbon-btn__icon` / `ribbon-btn__label` are layout slots, not a second type system.

### Icon buttons

```text
.prks-icon-btn
.prks-icon-btn--ghost
.prks-icon-btn--danger
.prks-icon-btn--sm
.prks-icon-btn--md
.prks-icon-btn--lg
```

Must have an accessible name, a square hit area, a centered Lucide icon, and the same hover / focus / disabled language as `.prks-btn`.

Use the same Lucide glyph and position for repeated tasks across the app. Use a pencil for editing, arrows for reordering, a link for connecting records, an X for removing an association and a trash can for deleting a record. Keep deletion last, visually separate from routine actions. Use the graph navigation glyph for View in graph.

For a compact `PrksButton`, pass a trusted `icon` key and a localized `compactLabel`. The name stays available to assistive technology and as a tooltip. If the SVG fails to load, the text stays visible. Keep short visible labels for unfamiliar actions, primary commits, settings categories and navigation. Let action groups wrap before narrow titles become unreadable. Use at least 44 px tap areas on touch screens and collapse excess space around them first. Size them under `(any-pointer: coarse)`, not `(pointer: coarse)`: a touchscreen laptop with a mouse still gets taps.

Do not use raw `<button style="background:none;border:none">` for new UI.

### Fields and forms

```text
.prks-field
.prks-field__label
.prks-field__control
.prks-field__help
.prks-field__error
.prks-input
.prks-select
.prks-textarea
.prks-form-actions
.prks-form-actions--split
.prks-recovery-codes
```

All controls share height, border, background, text, focus ring, disabled state, and error state. Textareas use the same border/surface/focus language but are not forced to fixed control height.

Example text has one colour in every field, theme and browser: the global `::placeholder` rule (`--text-tertiary`, full opacity). Do not set it for one field.

Preserve specialized EasyMDE, combobox, and segmented controls; their outer visual treatment must conform.

`.prks-field__label` is `text-xs` / 600. Do not uppercase it.

Migrated Vue forms wrap ordinary labeled native `input` / `select` / `textarea` in `PrksField`. The native control binds slot props `labelledBy` and `describedBy`: the label id, then help and error ids composed in that order (not replaced). Comboboxes, segmented status, EasyMDE, and search-advanced rows stay specialized and do not go through `PrksField`. Projects and the Argument editor use `PrksChoiceGroup` for short single-choice lists. Each group uses native radio inputs and adapts to its pane. For larger verdict lists or a saved verdict outside the catalog, the Argument editor keeps its compact label and select as direct flex children of `.prks-arg-row`. The `required` prop of `PrksField` adds the required marker below and passes `aria-required` to the control.

`.prks-field__required` is the required marker: the word `Required` in `text-2xs` tertiary text after a label (or a section title when the whole section is required). Required is never communicated by color, an asterisk, or placeholder text alone. Pair it with `aria-required="true"` on a native control; when the marker sits inside a `<label>`, mark the span `aria-hidden="true"` so the accessible name stays the field name. Optional groups use the matching `Optional` wording on their disclosure.

`.prks-form-actions--split` is an optional layout modifier: secondary `flex: 1`, primary `flex: 2`. Use it only when a form genuinely needs that ratio. It must not change control height, type, border, or color.

`.prks-recovery-codes` is a list of one-time secrets that the person must copy, such as recovery codes. It is a `ul` with `translate="no"`: monospace text, no bullets, in as many columns as the width allows. Under the list come secondary **Copy**, **Download** and **Print** with a status line that says whether the copy worked. The text file and the printed page hold the codes with the PRKS address, the login, the date and the warning that the codes are as safe to keep as a password. The codes leave the page when their dialog or Settings closes.

### Segmented controls

Existing `.prks-segmented` is canonical. Keep:

- normal segmented
- status segmented (Progress colors — domain, not generic accent)
- icon segmented

Normal segmented (`.prks-segmented--normal`) is one group in a 1px `--border-strong` frame, `--control-height-sm` tall. The selected segment uses the `--surface-selected` fill and `--text-primary`, never an accent border, underline or ring. Keyboard focus uses the shared 2px `--focus-ring` outline. Icon segments (`.prks-segmented--icons`) are square; the label is the accessible name and the tooltip.

### Page anatomy

Every ordinary PRKS page:

```text
Page
├── Page Header
│   ├── optional Back arrow (`.prks-nav-back`)
│   ├── Title
│   ├── optional summary/count (`.prks-page-summary` / `.prks-scope-line`)
│   └── Actions
├── optional Toolbar / Filter area
└── Content
```

```text
.prks-page
.prks-page-header
.prks-page-header__title-row
.prks-page-title
.prks-page-summary
.prks-scope-line
.prks-page-header__actions
.prks-toolbar
.prks-page-content
```

**List header:** Every list page draws its header with `PrksListHeader`, always in this order: icon, title, count, search, then the actions at the right edge. The icon and the title come from the sidebar link of the page, so the two are the same. The page of a status or a role has the name and the icon of that link. A part that a page does not have leaves no gap. Create is an icon button with a plus. A page that creates two kinds of record has two named buttons in the same place. When one line is too short, the search goes below the title and the create button stays at the right edge. Actions with words or several controls (`wide-actions`) then stand beside the search, and on a phone below it. The rows follow the width of the pane, not of the window. Tabs, status links and other choices of the page come below this header.

**Page width:** Lists and records have at most 1260px, in the middle of the main column. So the content has the same left edge on every page of a wide window. With the Details panel open, the same rule applies to the room that is left. Text in a record can be narrower, but it starts at the left edge of the title. A file, the Graph and split view use the whole main column.

Do not reinvent `display:flex; justify-content:space-between; align-items:center; gap:12px` inside generated HTML.

Consistency means shared visual grammar, not identical page structure. A tree remains a tree. A dense list remains a list.

### Overview and context summaries

Orientation belongs in the main column when it matters — not only in the right panel (which may be collapsed). Use one shared family from `frontend/js/overview-primitives.js`. Do not invent per-route summary markup.

| Class / helper | Role |
| --- | --- |
| `.prks-page-summary` / `prksPageSummaryHtml` | Optional page-header summary under the title (library glance, entity counts). |
| `.prks-scope-line` / Vue `PrksScopeLine` | Collection filter/result scope (“12 of 48 matching”, “128 People”). Its `role="status"` element stays mounted and takes no space while empty, so the first count is announced. |
| `.prks-rel-summary` / Vue `PrksRelSummary` on research details and the Work header (same-app links only) | Relationship strip near entity identity (folder · people · tags · parents). |
| `.prks-state-summary` / `prksStateSummaryHtml` | Compact Details/state strip (status · type · N tags) before card stacks. |
| `.prks-nav-attention` (`prksNavAttentionBadgeHtml` for the sync cue) | Restrained nav attention count (Processing inbox, queued sync). Icon or label context + count; color alone is never enough. |

Visual rules:

- Dense, muted secondary text; middot separators (`.prks-summary-sep`); no KPI cards, gauges, or decorative charts.
- Square and flat — same border/token language as the rest of the chrome.
- Omit unknown parts. **Unknown is not zero.** Offline-unavailable catalogs must not render “0 folders” / “0 files”.
- Prefer aggregates from catalogs already loaded (or one bounded list). No N+1 enrichment fetches for glance UI.
- Do not add overview chrome inside tiled PDF Work tiles that reintroduces a duplicate title, Back row, or taller collapsed Notes (see Work/PDF density composition).

### Cards versus rows

PRKS must not turn everything into a card.

Use a **card** (`.prks-card`) when the object is a discrete visual item, a thumbnail/cover is useful, and actions/metadata belong together.

Use a **list row** (`.prks-list-row`) when comparison/scanning density matters, many objects are displayed, or hierarchy/tree behavior matters.

Both share surface, border, selection, hover, focus, and metadata hierarchy. Work cards, person cards, and folder tree rows are domain layouts that use this grammar—they are not a license for per-feature decoration. Selected rows/cards use the quiet Selected / current state contract above (`--surface-selected` + optional `--border-strong` + weight/ARIA), never a loud outer purple ring or persistent accent stripe.

### Work-card metadata hierarchy

`PrksWorkCard` (`frontend-app/src/components/PrksWorkCard.vue`) is the single shared Work-card renderer across Recent, Progress, Search, Saved View detail, Person profiles, Type detail, Folder detail, and Folder Library Recently Added. Do not fork it into per-context components; vary presentation through its `options` (`subtitle`, `thumbPage`, `hideDocTypeBadge`, `suppressThumbnail`). File filters over cards (My Progress, Folder detail, Recently Added, Person files) use `workCardMatchesFilter` with a `nameFilterKey` query, so they fold text like every name filter. A filter hides the cards that do not match, and the selection survives it. Recent, File type detail and Saved View detail use `PrksCollectionFilter` the same way: a `PrksNameFilter`, then its count as a `PrksScopeLine` beside it (“2 of 3 matching”). With no match, `No files match your search.` shows below. Search results outside a Saved View have no local filter. Classic `work-cards.js` keeps shared thumbnail and browse-mode helpers used by that Vue card.

**Work browse density** is one global client preference (`localStorage` `prks.ui.workBrowseMode`: `cards` | `list`, default `cards`). Collection chrome hosts a compact Cards | List segmented control. Layout switches via a parent class on `.work-browse-collection` (`--cards` / `--list`) — never a per-route card fork, and never a refetch. Cards remain the default for visual ID; list mode is a dense research-library row (small thumb, fuller title/meta).

**Library browse headers** keep the order, Cards, List and Select together in Recent, Progress and File type results. The Recently added tab of Folders has the order, Cards and List below the tabs, so the header does not change with the tab. In a narrow pane, use labelled icons with a heavier stroke on the active layout. In the File Types directory, each type is one full-row link with a readable name, the existing document color swatch, an aligned file count and a chevron. Let long names wrap.

**Tags** keeps the color and relative usage of each tag in its leading bar. File and folder counts sit next to the name. The pencil and merge controls stay in separate columns with 44 px touch targets. Add columns of tags as the pane widens. When the unfiltered directory has six or more used tags, a Frequent group first lists up to three tags used more than once, most used first. Every other used tag appears once below it in the catalog order. Tags that no file or folder has come last, under **Unused**, with the same controls. A name or alias filter shows one flat list. Exact names and aliases come first, then names and aliases that start with the text, then other matches. Ties keep the catalog order. Enter opens the one exact match, or the only match, and does nothing when the choice is ambiguous. The directory and merge picker share the Publishers filter; in the merge picker Enter picks that tag as the target. The pencil opens **Edit tag**: the aliases, how a merge renames a tag, and the confirmed deletion in the header. A target selection always leads to a separate confirmation.

**Aliases in Tags and Publishers.** When the directory has alternate names, the Aliases button beside its count toggles a flat list of entries with aliases. Each row shows the original name followed by its aliases. Emphasize the alias that explains a match. The count compares visible entries with the whole directory. Toggling preserves the pane’s search and pressing Enter considers only visible results. Keep the pencil and merge controls separate and the merge picker independent. A refresh after editing keeps the current view. If the last alias disappears, keep the active button available to return to the full list. Successful publisher creation reveals the new entry unless the user changed the search or view during the request.

**Publishers** opens a row for the name of a new publisher from the create button in its header. The row stays open after Add, so that several names can follow each other, and Escape closes it. The filter orders matches and handles Enter as **Tags** describes. Show the matching alias below the name when it explains a result. The name opens files. Keep the pencil in a separate column so names and counts wrap clear of its 44 px touch target. The pencil opens **Edit publisher**: the name with Rename first, then the aliases. A compact quiet-danger trash **Delete publisher** stands in the dialog header, left of ×, and asks first. While a file uses the name or an alias, it is disabled: its tooltip and a line under the aliases say how many files use it and what to change first. The server refuses the deletion too. **Edit tag** has its **Delete tag** at the same place.

**Name matching.** Every in-page filter and picker finds names as Search does: case and accents do not count, so "culno" finds "Čulno". When two names differ only in accents, a picker lists the one spelled as typed first, and Enter takes it. It still offers to create a name that differs only in accents. Names of people, folders and files match with the words in any order, without commas: “Čolić, Ana” finds “Ana Čolić”. `đ` is the same as `d` and as `dj`, and Serbian Cyrillic the same as Latin: “Djordje” and “Ђорђе” find “Đorđe”. Compare two `nameFilterKey` values with `keyHas`, `keyStarts` and `keyIs`, never with `includes` or `===`.

**Similar names in pickers.** A picker that can create a record lists what exists first and its create row last, below a line. A name that is not the one typed but differs only in accents, or in one or two letters, is marked “similar name”; names under four letters allow no wrong letter. Enter takes the first row that exists, so a create is always a clear choice while a similar name is listed. The Folder search does the same: when no title matches, it shows the similar Folders before its create button.

**Long file lists** draw the first 60 files and add 60 more when the end comes near. At the end stand “60 of 848 files” and the small **Show more files** button for the keyboard, which moves the focus to the first new file. The filter, the counts, Select all, a Shift range and the order work on all files of the list. The selection comes from the data of the list, not from its cards. Every file list uses `PrksWorkList`.

**The place in a list.** Back and Forward return to the scroll position, the filter text and the file that was opened. Any other way to a list starts at the top without a filter: this is the rule for the file lists and for the Folder Library, People, Concepts, Positions, Arguments and Projects. Each visit has its own place, also when the same list is open twice in the history. Each tab and pane keeps its own places. When the opened file moved in the list, as in Recent, the list scrolls to it.

**The folder list beside an open folder** starts with the open folder in the middle and its parents open. It moves only when that row is not in view, and never moves the page.

**Search results** keep the result count with Cards, List, Save View and Select. The results of a tag, also in a Saved View, list the tagged Folders by path above the tagged files. On the Search page the count holds both. Cards, List and Select are for the files. On a narrow pane, give the heading its own line. Keep All fields and Advanced available as direct buttons. Switching modes preserves the draft until submission. Advanced has an `On paper` box under its fields; ticked, it opens a field for the place. Save View uses the displayed results. A tag search keeps its tag heading and has no free-text form. A search opened from a Saved View names that view above the heading, with a link, and keeps it while the criteria change. When the submitted criteria differ from the view, **Update view** saves them into it and shows the view; Save View then reads “Save as new view”. A view that changed elsewhere is not replaced without a second press: the message gives its new criteria.

**Saved Views** use one link per row for the name and search summary. Show the full name and up to two lines of criteria. Edit exposes every filter. Place Edit and quiet Delete beside it. The detail header shows the saved criteria and the result count under the name and keeps Cards, List, Open as Search, Select, Edit and Delete together. In the editor, use labelled segments for All, Advanced and Tag with native radio navigation. Keep Author and Publisher side by side and allow Enter to save from text fields.

**Thumbnail lifecycle** on the shared thumb slot: `loading` (skeleton) → `ready` | `error` (Unavailable) | `empty` (no applicable preview / offline suppress). Do not treat a white PDF page as unavailable. PDF thumbs stay `object-fit: contain`; video stays `cover`.

**Navigation:** card content is a real internal `<a class="work-card__link" href="#/works/:id">`. `.project-card--work-card` stays the bulk-selection container; the injected checkbox is a card child **outside** that anchor. The accessible name of the link is the title. Its description is the visible text of the card, by `aria-describedby`: credit and year, status, type, then the date or context. In Select mode the checkbox has the same description. While bulk selection is active, a plain click anywhere on the card and Enter/Space on the card or its Work link toggle selection instead of navigating. A modifier click or a middle click still opens the Work. The checkbox target is 28 px on desktop and 44 px on narrow and touch screens. List rows reserve a gutter for it, and a selected card tints its cover. In Select mode only selected cards have a tint. The card under the pointer keeps its plain fill and gets a neutral border, and a focused card shows the focus ring.

**Preview:** moving the pointer over cards opens nothing. A card with a thumbnail shows a small **zoom-in** button on its cover while the pointer or the focus is on the card. The button, or `P` on the focused Work link, opens a dialog with the title, the page of the thumbnail at a size to read (its own width of 560 px, or as high as the window allows), `PDF page N` and a primary **Open file**, which has the focus. Escape, `P`, the scrim and the header close it and return the focus to the card. A video keeps its landscape shape and has no page line. The button is a pointer shortcut and no tab stop; it does not appear on touch screens, on a card without a thumbnail, or in Select mode, where `P` does nothing too. A click on the cover still opens the Work.

Bibliographic identity precedes contextual metadata. The card reads, top to bottom:

1. Title (`.card-title`), clamped to 2 lines; the full title stays in a `title` attribute, never truncated in data.
2. `.work-card__meta` — stable bibliographic identity only: Author/Editor fallback credit line, then year.
   On a Person page the card leaves that person out: `with` and the other authors, or only the year (`personWorkCredit`).
3. `.work-card__context` — route-specific, lower-emphasis context (added/opened date, search abstract excerpt, Person credit/role). This is what `options.subtitle` renders into; it is never concatenated into `.work-card__meta`.
4. `.work-card__badges` — Progress status, document type, file size. Status/type stay at the bottom; do not promote them above the title. The file size is seen only where it has room beside them on their line.

In Recent, pair a clock with the localized date and time. In Recently added, pair a calendar-plus icon with the date. Keep these timestamps small and use secondary text for contrast. Allow the date to wrap in narrow lists. Keep the full localized subtitle as the link description, tooltip and visible fallback when the icon is unavailable.

Thumbnails carry a source class (`work-card__thumb--pdf` or `work-card__thumb--video`) from already-known `source_kind`/`file_path` data — no extra request to determine it. PDF thumbnails get a neutral padded frame (`object-fit: contain`, page visually separated from the frame) so a bright page doesn't read as a full-bleed photo in dark mode; video thumbnails stay `object-fit: cover`, full-bleed. A file without a usable thumbnail shows a source-appropriate label ("PDF"/"VIDEO"). An entry without a file shows "No PDF" on a dashed, unfilled cover, in Cards and in List, online and offline. Thumbnail `alt` stays empty — the card title is the semantic identity, not the image.

**Range selection:** Shift+click selects all visible cards from the last changed card to this one, in the order on screen, and marks no text. Shift with an arrow key selects the focused card and the next one, and moves the focus. A live region announces the count.

**Sort:** each list with Cards and List has one Sort control beside them (`PrksWorkSort`), when it has more than one file. A select names the field: title, first author, year, date added, last opened. An arrow button names and reverses the order. A new field starts in its usual direction: names from A, dates from the newest. Search and Saved Views start with "Best match", the order of the server, which has no direction. Entries without the value come last in both directions. The browser keeps one choice for each kind of list. Names compare without case or accents, and numbers in names compare by value (`prks.name_order` in PostgreSQL, `prksCompareNames` in the browser).

Work cards are navigation surfaces, not control panels: no per-card `…` menu, favorite, quick delete/edit, or status buttons. Clicking the Work link remains the one action; existing bulk-selection behavior is unaffected.

### Panels

```text
.prks-panel
.prks-panel__header
.prks-panel__body
.prks-panel__footer
```

Use for right-panel cards, grouped metadata, local editor/tool sections, and secondary detail surfaces. Do not nest bordered panels endlessly. Prefer one border boundary per meaningful grouping.

### Local / content tabs versus workspace tabs

These are different concepts. Mixing them will break the later workspace project.

**Local / content tabs** switch content inside a component (example: the Arguments kind filter). Canonical:

```text
.prks-tabs
.prks-tab
.prks-tab.is-active
```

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

### Command palette

Keep **Search or jump** as the accessible dialog and input name. Show it once in the empty field. Create, new-tab and split modes retain a visible heading as you type. Clear search sits inside the field and returns focus to it with the first result selected. Close sits outside the field and restores the opener. Tab and Shift+Tab cycle through the dialog controls. Arrow keys and Enter use the existing ordered options.

**Add by DOI or ISBN:** When the text is a DOI, an ISBN or a web address with a DOI, the first row is `Look up this DOI` or `Look up this ISBN` and names the service it asks. PRKS asks the service only after that choice. The found entry stands on one row of up to three lines: the title, then the people, year and journal, then the service and the folder it goes to. It has an `Add` mark in the accent colour at its end, and Enter or a click on the row adds it. The next row adds it and opens Edit metadata. An entry the library has already stands there instead, under `In your library already`, and opens. When the service does not know the number, or when there is no connection, the row says which of the two it is, and `Add it by hand` opens New File with the number filled in. These rows wrap. A Reader does not see them.

When arriving results remove the focused Split or New tab button, return focus to the query. An open confirmation or unsaved-changes prompt takes precedence over the palette.

**Ctrl/Cmd+K** opens the palette from every place, text fields and the Research Notes editor included. The exception is Ctrl+K in a text field on a Mac, which deletes to the end of the line; Cmd+K opens the palette there.

Show search scopes in two columns with distinct icons. Keep the full query in each scope's accessible name and tooltip. Results and toolbar buttons have at least 44 px of height on narrow and touch screens. The phone footer keeps the current workspace location without the desktop shortcut list. When a software keyboard reduces the visible area, the palette follows the visual viewport, hides the hint strip and leaves results scrollable between the input and active action. Keep the active file and action on one line, truncating long labels with an ellipsis while preserving their full names and tooltips. Restore normal layout when the keyboard closes, the palette closes or the user pinch-zooms. Composition keys belong to the input method.

### Workspace / tab visual contract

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

### Workspace interaction invariants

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

### Work / PDF composition (density)

Dense tiled reading is the primary stress case. Prefer **composition** over indiscriminate shrink: remove redundant identity and reclaim height for the PDF (or other useful research context), not blank margin.

**Identity hierarchy (one owner):**

| Mode | Title authority | PDF toolbar identity |
| --- | --- | --- |
| Tiled | Tile header (and tab strip) | Do **not** repeat the Work title; document type may remain |
| Stacked PDF (no `.page-header--work`) | PDF toolbar title (and tab strip) | Keep title + type. Wrap the type within the toolbar when space is tight. |
| Stacked PDF, Work 520px wide or narrower | Contextual Back row, title at its end (and tab strip) | None. |
| Stacked PDF in a low window (see Low windows) | PDF toolbar title (and tab strip) | Keep title + type after the back arrow. None in a Work 600px wide or narrower. |
| Non-PDF Work | `.page-header--work` title | n/a |

A PDF toolbar with no room for its controls wraps to a second row. Every control stays inside the pane; none is cut off or needs a horizontal scroll. In a Work reader 750px wide or narrower, Highlight, Underline, Undo and Redo move into More tools, so the toolbar keeps one row on a phone held sideways. A reader 520px wide or narrower gives its height to the page: Zoom in and Zoom out move into the zoom menu, and in a Work, Previous and Next page move into More tools. Those four keep their menu open for the next press. Each entry of More tools shows its icon and its name. The toolbar then fits one row down to a 340px phone. A toolbar menu that is taller than the reader scrolls. On a device with a touch screen every toolbar control and menu entry is 44px high. A reader 520px wide or narrower then moves Pointer and Pan into More tools, after the page buttons, and its buttons are 40px wide, so that the toolbar still fits one row down to a 360px phone.

Do not add a third in-pane title row. Right-panel Details may still show the Title field for editing — that is metadata, not chrome duplication of the tile header.

**Contextual Back:** A detail page starts its title row with a back arrow (`.page-header > .prks-nav-back`): an icon link of 32 px, 44 px on a touch or narrow screen, centred on the first line of the title. Only the arrow is a link. Its tooltip and accessible name are “Back to” and the destination: the page the user came from, or the list of the record. The header content stands beside it, and a second line of the header (record kind above, counts below) starts at the title, not under the arrow. The `.prks-nav-back-row--work` row is for stacked PDF-without-header navigation. In a Work 520px wide or narrower it also shows the title; a long Back label takes at most 45% of the row. In a low window the arrow alone stands at the start of the PDF toolbar. In **tiled** mode, suppress it — workspace tabs and pane chrome already provide orientation. Do not remove Back from stacked PDF Works.

**PDF viewer in tiles:** Inside a tiled Work pane, the viewer must honor the pane’s height (`min-height: 0` on `.prks-pdf-viewer`). A large vendor min-height must not force Secondary panes to clip or waste chrome.

**Annotation drawer:** Keep the page jump, Copy link, comment and delete actions available without hover. Comment and delete use compact buttons with text fallback. The PDF toolbar Annotations control opens the list on the PDF pane. Work Details stays the metadata panel. While that tiled panel is open, the toolbar control stays at the start of Secondary PDF toolbars so it remains in the part of the pane the panel does not cover. Overlay is absolutely positioned inside `.work-pdf-pane` and does not change the viewer’s width, zoom, or reading position, and does not recreate the viewer. Pin, on a wide pane, places the list in the pane’s row so the viewer box actually narrows; Fit Width and Fit Page recompute from that box, and an explicit zoom percentage stays. The list width is resizable and remembered on this device. A narrow pane stays overlay. A phone-width window, or Force mobile layout, uses a full-pane sheet. Pin and unpin do not recreate the viewer. A `[[pdf:id]]` link in Research Notes follows the usual link clicks. An annotation of the open PDF shows in place; one of another Work opens that Work at the annotation. A link that leads nowhere says why.

**Annotations control:** Except beside an open tiled panel, it is the last control of the PDF toolbar, at the right end. It opens and closes the list, so the list has no Close button of its own. Escape in the list also closes it. The list starts at the lower edge of the toolbar, at the toolbar's present height, as an overlay and as a sheet. The toolbar and its menus thus stay usable.

**Reading keys:** While the PDF pages have the focus, after a click in them or with Tab, Up and Down move by a small step, Left and Right move a page wider than the pane, Page Down and Space move by a screen, Page Up and Shift+Space move back, and Home and End go to the first and last page. With two pages side by side, Page Down and Page Up move by a pair, and Space still moves by a screen. A screen keeps a tenth of the old one in view. Only the focused reader moves, and a text field or a button keeps its own keys.

**First zoom:** Until the reader chooses a zoom, a PDF fits the width up to 150% and stands in the middle of the pane. A chosen Fit width has no limit.

**Pages side by side:** The zoom menu has One page, Two pages, and Two pages with a cover, where the first page stands alone. The choice is remembered for each file, with the page and the zoom. Two pages stand side by side only where both fit at 70% or more. A narrower pane shows one page, keeps the choice, and shows the pair again when it is wide enough. The menu then disables the two choices and says why. Choosing two pages keeps the zoom when the pair fits, and fits the width when it does not. The page box names the left page and the last page of the pair: `3–4 / 20`. A PDF with one page does not offer the choice.

**Zoom memory:** A PDF opens on this device with the zoom that was used last. Fit width and Fit page are remembered as fits, so they follow the size of the pane. Fit width uses the page width that most pages of the file have, so one fold-out does not make every other page small. Of several equally common widths it uses the widest. “Remember PDF page and zoom per file” in Settings turns this off together with the page.

**Outline panel:** The PDF toolbar Outline control opens the document outline as a tree on the left of the pages. It is an overlay, so it does not change the viewer's width, zoom, or reading position. Choosing an entry scrolls to its destination and keeps the zoom. A viewer narrower than 640px closes the panel after the jump and moves focus to the pages; a wider one keeps it open. While the outline is open, Find in document wraps into the space to its right, so neither covers the other. In a narrow viewer that space is too small, so opening one closes the other. A viewer that narrows with both open keeps the one that holds focus. The entry of the place in view is marked: it is the last entry whose destination is above the reading line. The panel opens with that entry visible and focused, and the mark follows the reader. When its branch is closed, the nearest visible parent has the mark. A change of the mark opens the parents once and never closes a branch or moves the focus. The tree follows the ARIA tree keyboard pattern (arrows, Home, End, Enter, Space). Escape closes it and returns focus to the toolbar control. A PDF without an outline says so in the panel.

**Page labels:** A PDF with page labels shows the label of the current page in the toolbar page box and its position beside it as `PDF 6 / 240`. A viewer 860px wide or narrower shows the position as `#6` and keeps the page box at most four characters wide, so the toolbar is no wider than for a PDF without labels. A PDF without labels shows `6 / 240`. A page without a label shows an empty box with the position. The box takes a label, or `#` and a number for a position. In a PDF with labels a number without `#` is a label, never a position. A label that more than one page has opens a menu of those pages under the box; the viewer does not choose one. A label can read as a position (`#2`): the menu then lists the page at that position and the pages with that label. A box left as it was shown does not navigate when focus leaves it. A label that no page has shows a message under the box and does not navigate. The outline and the annotation list show the label and keep the position (`Page iv (PDF 6)`). In Work mode the position beside the page box is the Page numbering control: it opens the Page numbering dialog, and its tooltip gives the full position. The toolbar MUST NOT get a separate control for it, because a Work toolbar has no spare width at the default reader size. In the other modes the position is plain text.

**Way back after a jump:** A link in the PDF, an outline entry, a page typed in the page box, an annotation, a Passage and a Find result are jumps. Each jump keeps the place it left, and steps from one Find result to the next are one jump. For 8 seconds after a jump, and while the pointer or the focus is on it, a quiet button over the pages says `Back to page N`. Alt+Left goes back and Alt+Right goes forward while the focus is in the reader; without a place in that direction the key does nothing, and the browser does not leave the file. After a link jump the pages have the focus.

**Page color:** The zoom menu has Page color with White, Warm and Dark. Warm lays a paper tone over the page. Dark inverts the page and keeps its hues, so pictures are inverted too. The choice is per theme and is remembered on this device. White is the first choice in both themes. It changes only the screen: the file, a saved copy and print stay as they are.

**Copied text:** Copy in the selection menu, Ctrl/Cmd+C, Save as Passage and every later way to take text out of the reader give one text: a paragraph has no line breaks inside, an empty line separates two paragraphs, and a word that was cut at the end of a line is whole. Verse, lists, headings, tables and code keep their lines. When the page does not show clearly that the text goes on, the break stays. Shift with Copy gives the lines as they are on the page, and the tooltip of Copy says so. Text of saved Passages never changes.

**PDF without text:** A scan has no text to select, find or index, and the reader says so instead of failing silently. The first drag over a page without text shows a notice over the pages, once per opened file: `This PDF is a scan without text.` when no page has text, or `This page has no text to select.` for one page. In a Work the notice offers Transcribe a region. Find says the same in place of `No matches`, and names the number of pages without text when only some have none. While a region is drawn, the notice says what to do and that Escape cancels. Work Details says `Scan without text. Search does not find its content.` once the server has read the whole file and found no text. A file that could not be read, or was not read yet, MUST NOT be called a scan.

**Find in document:** The toolbar Find control (search icon, tooltip naming Ctrl+F) and Ctrl/Cmd+F anywhere in the PDF pane, including the focused pane itself, open the find bar and focus its field. The first match of each query, and each Next or Previous, scrolls into view and keeps the active-match highlight. Closing the bar returns focus to the pages.

**Marking text again:** Text that is marked already is not marked twice. A Highlight or Underline inside markup of the same look selects that markup and opens its comment. A selection that reaches past its end makes that markup longer. Its comment stays, and one Undo takes it back. When the text reaches two comments, the second annotation stays as it is, so no comment is lost. Highlight over Underline keeps both. While Highlight or Underline is active in the toolbar, a drag can start on marked text; with the Pointer, a press there opens that markup. Markup of another author, or with another look, is never changed: another person or program made it.

**Passages:** The page reference jumps to the capture when the reader has its current file. Keep Capture again labeled beside the compact title and delete actions. Show two to four corrections directly when moving project links. The selection menu of the reader has Save as Passage, after Highlight and Underline. It is present in Work mode only. A saved Passage appears in the Passages card of Work Details; the reader shows no dialog for a save. A capture that PRKS cannot save opens the alert dialog, because the reader has no inline surface for it. The Passages card lists each Passage with its quote, its page and its state. Go to page moves the reading position of the pane that owns the Work and keeps the zoom. The title editor opens in the row. Delete asks with `Delete Passage`. The comment popup keeps a labelled quiet-danger Delete annotation and an icon Cancel in its header, apart from the save actions under the comment. For a text markup annotation (highlight, underline, squiggly, strikeout) those save actions are Save as Passage, then Save comment; a shape or ink has no Save as Passage. Save as Passage saves the text that the annotation marks and keeps the popup open. While that save runs, the action is busy with the label `Saving as Passage…` and takes no second activation, also when the popup of that annotation opens again. A row adds `Now page` with the label that its page shows now, when that label is not the captured label. A capture that the server refused stays above the list with the reason, its text, Copy text and Discard; Discard asks with `Discard capture`. Capture again on a row asks the user to select the right text in the PDF; the next capture corrects that Passage, and the row keeps a Cancel until then. A corrected Passage stays in the list and says that a later capture corrects it. The reader underlines each Passage of the file it shows; the marks take no pointer input. Transcribe a region in the heading row of the card moves the focus into the reader and lets the user drag one rectangle on a page, with a crosshair pointer, above the page's annotations and menus. Escape in the reader or Cancel beside the card's hint ends the pick; the hint and Cancel leave once the rectangle is picked, and Transcribe a region stays disabled until the text is saved or cancelled. The text prompt then takes the typed text, and its confirm control is `Save as Passage`. A capture that PRKS cannot save opens the prompt again with the typed text and the reason; when that refusal ended the correction, its confirm control is `Save as a new Passage`.

### Research Notes presentation

Research Notes remain TabContext-owned (drafts, sync, EasyMDE). Presentation only:

| State | Presentation |
| --- | --- |
| Collapsed | Tiny disclosure: one compact row at `--control-height-sm` (28px). Label + expand control + compact save/sync cue (short status text and/or quiet sync dot). Truncate long copy; do not hide all note/save/sync feedback, and do not restore a verbose status row. Discoverable, not a second title bar. |
| Collapsed, beside the PDF | Rail at `--control-height-md` (32px): the expand control on top, then the save/sync cue and the label as vertical text, not clipped. The split handle is absent, so the kept width cannot change. |
| Expanded, wide container (≥ ~720px), **stacked** | Sidecar beside the PDF (side split + `.work-split-handle`). A docked Details panel that takes this width closes first, unless the user opened it (see **Notes before Details**). |
| Expanded, **tiled** pane (any width) | Drawer overlay — always. Never a side strip against the Main/Secondary separator (that stole divider pointer hits and stole PDF width). The “Research notes beside PDF when narrow” preference does **not** apply in tiled mode. |
| Expanded, narrow stacked container (&lt; ~720px) | Drawer overlay over the PDF. The Settings toggle “Research notes beside PDF when narrow” may force a sidecar on narrow **stacked** widths only (container-aware, not phone-only; never overrides tiled). A container narrower than 416px has no room for both and keeps the drawer. |

**Video:** The player has the shape 16:9 and takes the full width of its column, unless the window is too low for that. Beside a video, Notes start narrower than beside a PDF (30% instead of 38%, never below 280px), so the player is larger. Where Notes would be a drawer over a PDF, they stand directly under a video and take the rest of the height; where both do not fit, the video becomes smaller first. They start open there, also on a phone. The header has “Open on YouTube” beside the title on each page with a YouTube player: a page cannot tell reliably that a player failed. It opens a new browser tab. Without a connection the plug picture, a sentence that the notes still work and Try again take the place of the player. A player that is already there stays when the connection goes, because only the PRKS server can be away.

The collapsed Notes row shows a short save status (Saved, Saving…, Saved locally, PDF not updated, Not saved, Conflict, Offline, Read-only). The full status stays its accessible name and tooltip. A Notes pane beside a PDF is at least 280px wide; a narrower saved width becomes 280px. At that width the title with its controls and the formatting toolbar each take one line, and the counters, which need more than 320px, are hidden. The saved badge shows its text when there is room beside the title, else its dot with the text as a tooltip. The formatting toolbar never wraps: tools without room move into its More tools menu, which names each one. Bold, Italic, Concept, Argument and Preview stay out of the menu the longest. Above the on-screen keyboard the row scrolls instead.

An expanded Notes pane beside a PDF has a Show notes only toggle. It covers the PDF with the editor and restores the split on the next press or on Collapse. The PDF viewer and the editor stay mounted, so the page position and the draft survive.

While an on-screen keyboard covers the page of a touch-first device, the focused Notes editor fits the visible area above it, and Hide keyboard closes the keyboard. The frame keeps at least one visible line around the caret, also when a notice appears above the editor while typing. The header stays one row: save and sync cues sit beside the title and are shortened. An annotation conflict shows only the short `Conflict` cue, and draft review waits; their buttons return when the keyboard closes. The unprotected-recovery warning stays visible on one line.

An open note and the Reminders of a file follow the newest saved text while PRKS is online. PRKS looks after a save in another window of the browser, when the window gets the focus, when the connection returns, when the note is used after a pause, and every 30 seconds while the page is visible. Without own changes the new text appears by itself, the caret, the reading position and the own undo steps stay, and the save line says “Updated” for four seconds. A note with own changes keeps them; its save never replaces a text that this window did not show.

While a note opens, the Notes pane already has its final place and size, and the PDF beside it keeps its width. The tools are visible and inactive. After 300 ms the pane shows “Opening your note…” and a picture of a pen that writes lines; its loop has no visible restart, and with reduced motion the finished lines stand still. The pane takes no text before the editor is there. The editor takes the focus only when the user had already clicked or tabbed into the note. When the editor cannot start, the pane says so, shows the note as text for reading, and offers **Try again**.

Collapsed disclosure must stay visible in every Work that has Notes. Reclaimed space goes to the PDF (or existing research context), never to empty decorative padding.

**Details button:** The ribbon has the Details button at every width, on each page that has a Details panel, always as its last control. On a wide window it closes and opens the docked panel, and the page takes the room. The choice is remembered on this device and is the same on every page. A closed panel keeps its content: an edit that is not saved and a Graph selection are there when it opens again. The docked panel has no Close button of its own.

**Notes before Details:** Where the notes do not fit beside the file only because the docked Details panel is open, the panel closes for that page and the notes stand beside the file, as at 1280×800, 1180×760 and 1024×768. This is automatic only while the user has not chosen: a panel that the user opened there stays, and the notes are then a drawer. A panel that the user closed stays closed on every page. To open it on a page without open notes gives the automatic behaviour back. On a page without open notes the panel is back.

**File layouts:** The tab bar has one segmented group beside Split, on file pages only: **Read** (only the file), **Read + notes**, **Everything** (with Details). F8 goes to the next one and Shift+F8 to the one before, also while the notes or the PDF have the focus. A layout never discards an edit in Details, and it keeps the page of the PDF, the text of the note and the caret. When Read hides a note that had the focus, the PDF pages get it, and the note gets it back with the next layout that shows it. On a wide window the layout is for all files on this device; on other pages the Details button decides. The Notes and Details controls stay: when they give a mix without a name, no segment is selected. In split view the group acts on the focused pane. A small window starts with Read, except for a video: its notes stand under the player and start open. The labels are hidden when the main column is 1000px wide or less, and on a phone the layouts are in the menu of the tab bar.

In the dense tiled desktop shell (and on mobile), the right Details panel is a dismissible, fixed-position overlay (`position: fixed`, slides via `transform`), not a layout participant — opening or closing it never changes pane widths, split ratios, or workspace canvas width. It closes via Escape, the Details ribbon toggle, or an explicit Close (`×`, labeled "Close details") in its own header, all routed through the one canonical `prksToggleRightPanelOverlay()` path. Closing the panel is purely a visibility change: it must not clear a Graph node/edge selection or any other owning route's state — reopening the panel restores whatever it was already showing.

Details belongs to the page in the main area. While another page loads, the panel is empty and keeps its place, or it is hidden when that page has no Details. Where the old page stays on screen until the new one is there, as from a Person to People, its Details stays with it. After a failed load, on a “not found” page and on a page that is not available offline, it is hidden or tells only about that page.

Tiling:

- main/master tile owns the left column; the Secondary region holds a recursive tree of one or more tiles
- the root Main/Secondary split is directly resizable (default ~58/42); every internal Secondary split node has its own independent, locally-scoped ratio (default 0.5)
- a thin `.prks-splitter` divider separates every pair of adjacent tiles/regions (root and nested alike); no heavy card shadow around any tile
- stacked mode has no visible tile chrome, and no separator
- at most 4 TabContexts are ever mounted at once (1 Main + 3 Secondary); the cap is enforced predictably (see below), not silently

**Suggestions after `[[`.** The list has the look of the app's other lists: at most eight rows, each with the icon of its kind, the name in full on up to two lines, and a second line that tells records of the same name apart (author and year, or the Folder). Without a query, the files opened last come first. A chosen file or person is written with its id (`[[work:W-…|Title]]`), so the link stays when the title changes and the preview shows the present title. A plain title that several files have opens the search for it, marked `(?)`.

**Text of the preview.** The Aa button opens one menu with Font (Inter, Serif, Mono), Size (Small, Normal, Large) and Line width (Full, 70 letters). The choice applies at once to the preview of every note on the device and keeps the reading position. It changes neither the editor's source, nor other Markdown in the app, nor paper. Serif and Mono are system fonts with the Latin and Cyrillic letters of Serbo-Croatian.

### Print

Paper gets the content of the focused page and nothing of the app: no navigation, tabs, toolbars, buttons or fields. The content runs over as many sheets as it needs, in the light theme also when the app is dark. A Work prints its title, a source line (authors, year, where it was published) and its whole Research Notes, saved or not, without the PDF. An open dialog prints as it is on the screen.

A new control that is not a `button`, a form field, a `nav` or a `toolbar` MUST be added to the print rules in `style.css`.

### Find in Research Notes

Tab and Shift+Tab leave the editor and never change the note. **One level deeper** and **One level back** move the selected list items, with the items under them, or the selected quotes. They are two tools in the toolbar, disabled where they can do nothing, and the keys Alt+Shift+→ and Alt+Shift+← (⌃⌘→ and ⌃⌘← on a Mac). Alt+Shift+Down and Up (⌃⌘ on a Mac) change the level of a heading, because Ctrl+H replaces. The Notes help, the tooltips and the list of keyboard shortcuts name these keys. A shortcut MUST NOT name a sign that a common keyboard layout does not have; where the place of a key counts, show the sign that the browser reports for it.

Headings in the source stay close to the text: 20px for level 1, 17px for level 2, bold text for the rest. The Notes preview and the text of a Concept, Position or Argument share one style for rendered Markdown.

**Tasks, footnotes, formulas and marked words.** Rendered notes show `- [ ]` as a box, `[^1]` as a footnote, `$…$` and `$$…$$` as formulas and `==…==` as marked words. PRKS makes boxes, footnote buttons and formulas itself after the sanitizer; a note cannot bring its own form fields or ids.

- A box in the preview changes one line of the note, with undo, and the note saves as usual. The focus stays on the box. A Reader and paper see the same boxes, locked. A box is at least 24px on a touch screen. The text of a finished task is struck through and uses `--text-secondary`, so it stays readable.
- A footnote number and its way back are buttons. Each finds its pair in its own note, so the same note can be open in two panes.
- Marked words use `--note-mark`. Selection, search results and PDF highlights MUST NOT use it.
- Each paragraph, heading, list, quote and table cell follows the direction of its own letters, so Arabic or Hebrew begins at the right and English in the same note at the left. The editor has one direction for the whole note: the direction of most of its letters. Titles, names and text fields also follow their own letters; the layout of the app does not change. A line that joins facts, such as author and year, MUST use `joinFacts`, so that a number does not change its place.
- A formula that cannot be read shows its own text and a short message in `--text-danger`. A wide formula scrolls inside its own box. The formula program loads with the first formula.

The magnifying glass in the expanded Notes header opens Find in the current pane and temporarily leaves Markdown preview. It uses the live draft, including unsaved text. Keep the editor mounted throughout.

- With an empty query, show the outline in place of the draft on all screen sizes. A desktop side pane can be as narrow as a phone. List the editor’s nonempty hash headings in document order. Indent nested headings, mark the section containing the caret and show line numbers to distinguish repeated titles. Skip code samples. When a finger or pen opens Find, let the user choose a heading without opening the keyboard. A mouse or keyboard opening focuses the search field, also on a touch laptop. Down and Up move between the field and headings.
- Typing replaces the outline with the draft and puts the match count, previous, next and cursor controls in the formatting toolbar’s space. Notes without headings open here directly. Search is literal and ignores case and accents. Enter and Shift+Enter cycle through matches. Highlight only the active match. Clearing the field brings the outline back when available.
- Choosing a heading or **Move cursor after match** closes Find, keeps preview off and focuses the editor at the start of the heading or just after the matched text. Neither action selects or replaces text.
- While the focus is in the Notes, Ctrl/Cmd+F opens Find with the selected text. The second press goes to the browser. In the PDF the same key opens Find in document.
- Ctrl+H (⌥⌘F on a Mac) or the Replace button opens a second row with **Replace** and **All**. Replace takes only the places written exactly as typed. A checkbox adds other capitals and accents. The count always shows the places that would change, and one Undo takes back **All**. A Reader sees no Replace.
- **List of headings** in the formatting toolbar opens the outline alone, with the words of the note and of the present section. It works in the preview too. There, choosing a heading scrolls the preview and keeps it open.
- Escape or Close restores the earlier reading position and preview mode. Focus returns to the text when a key opened Find there, otherwise to the control that opened it. An edit or a sync replacement closes Find and drops the old matches and outline. Find has no save or sync state of its own.
- On a touch screen, the Find field fits the Notes pane above the software keyboard in the same frame as the editor, with the same Hide keyboard control.

### Research Notes recovery

Browser recovery copies of Research Notes (#466) surface through two pieces, both inside the Work's Notes pane and both built from existing primitives:

- **Recovery notice** (`.editor-recovery-notice`): one compact row above the editor. `PrksInlineMessage` text plus a secondary `Review` button and a quiet `Hide` button. It counts unsaved drafts from other tabs or sessions, says how many are incomplete, and says when changes are waiting to sync. It never says “saved” and never shows the text of an editor that is still open elsewhere. Hiding it is per mount and never discards; it comes back on the next mount while drafts remain. It is hidden while the Notes pane is collapsed.
- **Not protected warning**: the same row in `--warning` tone, “Not protected if the browser closes: …”, naming why, when this tab cannot write its recovery copy (storage full or unavailable). The leave prompt stays active until the text reaches the server.
- **Review dialog** (`#editor-recovery-review-modal`, `.editor-recovery-review`): a standard modal (shared scrim, header close, Escape through the modal lifecycle). A single draft opens directly. For multiple drafts, the picker sits beside the details on desktop and above them on phones. Show the Work or Folder, time, origin, completeness, length, recovery reason, server state and pending sync. Put Copy beside the text. Offer Restore draft only when adoption is safe. Discard draft always requires confirmation with Cancel focused. If ownership is uncertain, warn that a tab could still be open and recheck ownership before deleting.

Compare replaces the picker with the read-only current note and editable “Text to keep”, starting with the recovered draft. Stack the fields on phones and keep the actions above the keyboard. Append current adds the current note to the working text without saving. Only a confirmed Replace note writes through the normal editor path. Once the text to keep has been edited, `Close`, `Back`, Escape and the backdrop ask before dropping it (`Discard text` / `Keep editing`), and a refused Replace keeps it while the draft can still be compared; when the refresh ends the comparison, a warning row keeps the edited text copyable until Review closes. If the editor itself goes away (browser Back, a route or pane change), a Review holding edited text stays open but disconnected: nothing in it can act, the edited text stays copyable, and closing still asks; any other Review closes with its editor. There is no “Save” action: restoring only puts text back in the editor, and the normal save path sends it.

Incomplete drafts are labelled “Incomplete” and offer only Copy and Discard. A stale action (another tab took the draft, or the note changed) is refused with an inline message and the dialog refreshes.

Work Reminders (#474) and Folder Reminders (#534) use the same notice and Review dialog, configured with the subject “Reminders”. The notice sits in the Reminders card between its heading and the field, with the same dense row and tones; Review names Reminders in its title and texts. Only one Review is open per page, whichever editor opened it.

**Settings → Diagnostics → Editor recovery drafts** (#466 slice 5, `.editor-recovery-diag`, Vue at `#prks-settings-recovery-root`) is its own section after the offline cache, separate from the unsynchronized-changes list and labelled as recovery copies kept on this device, not changes waiting to sync. It loads with the first activation of Diagnostics and on `Refresh drafts`. One dense flat row per draft (rules between rows, no cards): kind (Research Notes, Work Reminders, Folder Reminders) and a link to its Work or Folder by id, then last typed time, length, origin, complete or incomplete, what its save was doing, the revision it was typed on, and flags (`A newer version is already on the server`, `Its Work was deleted from this browser`, `Not changed for over 30 days`). Records PRKS cannot read and emergency copies outside recovery storage are rows too. Actions are small secondary `View text` (read-only textarea, first 200,000 characters), `Copy text`, `Download` (a `.txt` file), and quiet-danger `Discard draft` for a stored draft no editor holds. Discard uses the destructive confirm (Cancel focused); for an owner that could not be proven gone the message is the same as Review's. A draft open in an editor shows “It is open in an editor now. Continue there.” and no text or discard. Unreadable records and emergency copies are copy-only (`Copy raw data` for an unparsable emergency copy). Unavailable storage, refused local storage, and more than 256 MB in total each show a warning row; nothing is removed automatically. There is no Restore here: restoring stays in the editor's notice and Review.

Every question about unsaved text in a form has the title `Discard unsaved changes?`, then `Keep editing` and `Discard changes`. The message may name the text that goes. A form that saved and closes itself does not ask.

A destructive confirm, and the unsaved-change prompt, ignore the second click of a double-click on Delete, Discard and the scrim. The click that opens a confirm can repeat on the button that appears under it, and that repeat never answers it. Keyboard and a fresh single click answer as usual.

A confirm answers one question with Cancel and one action. A third choice (`alternativeLabel`) is allowed when the question has two useful answers, such as Open it or Create another for a name that a Position or an Argument already has. It is a secondary button between Cancel and the main action, and Escape and the scrim still mean Cancel.

Deleting a Folder (asked only with no files and no subfolders) says what goes with it: `This folder has no files or subfolders.`, then the Reminders line, then the tags line, then `This cannot be undone.` The reads are not atomic with sync, so the confirm gives what it saw and never says that something is absent. Reminders: `Its Reminders (N characters) will be permanently deleted.` when a fresh server read and the queue agree on one text (typed, queued or saved; a queued edit is cancelled, so the saved copy counts too), `Its Reminders will be permanently deleted.` when there is text but no single trusted copy, else `Any Reminders it has will be permanently deleted.` Tags: `Its tag will be removed from it.` or `Its N tags will be removed from it.` when a fresh server read shows tags and no tag change of the Folder is unsettled, else `Any tags will be removed from it.` It never calls the folder empty. If the user moves to another tab, or a confirm or prompt opens, before the read finishes, no confirm appears.

Deleting a Work (#533) uses the ordinary destructive confirm (`Delete file?`, `Delete file`, Cancel non-destructive). Its message names what goes, then says that it is final: `This deletes the PDF, its notes and its highlights. You cannot undo it.` It gives the number of Passages when there are some, and says `any Passages` when they could not be counted. A file that is not a PDF names the file and its notes. Only when this browser keeps unsaved text of the notes, or cannot read whether it does, a third sentence says `Text of its notes that is not saved yet can be lost too.` It never says that the drafts are already removed: a delete that is only queued keeps them, and they stay reviewable if the delete fails.

### Main/Secondary divider

The root split between Main and Secondary is workspace-owned canonical preference: one normalized ratio (`mainSplitRatio`, default `0.58`, meaning Main width / usable split width, usable width excluding the separator track). Workspace Persistence v1 stores that preferred ratio (and each nested split node's preferred ratio) in browser `localStorage`. Constrained/effective ratios applied by ResizeObserver are not stored. The preference follows workspace *roles*, not tab identity — Make Main, adding/removing Secondary panes, Hide/Show split, and the narrow responsive fallback all preserve the current ratio unchanged.

Divider contract:

- 1px normal separator (`.prks-splitter.prks-splitter--vertical`); a substantially wider invisible pointer hit target via `::after`; `z-index: var(--z-panel)` so the separator stays above adjacent tiles (tiles use `isolation: isolate` so Notes drawer / PDF overlays cannot escape over sibling dividers)
- idle: 1px track with a short neutral centre grip (`::before`); hover / active drag: the grip turns accent without changing the grid track; keyboard focus: the same grip plus a clear `:focus-visible` outline
- on touch screens (`any-pointer: coarse`) the centre grip alone takes a 44 px cross-axis hit area; the rest of the edge stays narrow so controls near it stay reachable. The Work Notes divider gets the same centre hit area
- a drag keeps the offset between the pointer and the track edge, so grabbing the grip off-centre does not jump the split
- do not make the divider visually thick just to make it draggable; the visual indicator must not shift pane geometry
- pointer drag uses `setPointerCapture()` so dragging stays stable while the pointer crosses tile content (PDF viewer, EasyMDE, buttons)
- `role="separator"`, `tabindex="0"`, `aria-orientation="vertical"`, `aria-valuemin`/`aria-valuemax`/`aria-valuenow`/`aria-valuetext` (whole percentages) kept current on every resize
- keyboard: Left/Right resize by a small step, Shift+Left/Right by a larger step, Home/End jump to the dynamic min/max allowed width, double-click resets to default with a live-region announcement
- Main/Secondary each have one centralized minimum pixel width; the ratio is clamped against those minimums recomputed from the *measured* canvas width, not a fixed 0.25–0.75 band
- resizing is layout-only: it never mounts/unmounts a TabContext, never re-renders a route, and never triggers a leave guard; the canonical ratio updates without a full workspace repaint, and the DOM applies the resulting exact pixel width/height via a CSS custom property
- rendered only when split view is actually visible (never in stacked/narrow-fallback mode)

### Nested Secondary split dividers

Every internal Secondary split node (`type: "split"`, `axis: "left-right" | "top-bottom"`) gets its own separator, sharing the root divider's exact mechanics and visual language — there is one separator implementation, not two:

- `left-right` splits get a vertical `.prks-splitter--vertical` divider (col-resize cursor); `top-bottom` splits get a horizontal `.prks-splitter--horizontal` divider (row-resize cursor)
- `role="separator"`, `tabindex="0"`, `aria-orientation`, `aria-valuemin`/`aria-valuemax`/`aria-valuenow`/`aria-valuetext` kept current on every resize; keyed by that split node's own stable ID (`data-prks-split-id`)
- keyboard: the axis-appropriate arrow keys resize by a small step, Shift+arrow by a larger step, Home/End jump to that split's own dynamic min/max, double-click resets that one split to 0.5 (not the root's 58/42) with a live-region announcement
- each split node's minimum sizes are centralized constants (`PRKS_NESTED_MIN_WIDTH_PX` / `PRKS_NESTED_MIN_HEIGHT_PX`) and are measured against that split's own container, never the window or workspace root; both children of a nested split share the same minimum (no Main/Secondary role distinction inside Secondary)
- if a split's container becomes too small to honor both children's minimums, its ratio clamps safely to that split's own midpoint rather than producing a negative/overflowing pane — this is expected, container-local behavior, not an error
- dragging or keyboard-resizing one split node never touches the root `mainSplitRatio` or any other split node's ratio; it never mounts/unmounts a TabContext, re-renders a route, or triggers a leave guard
- nested ratios are canonical user preference, exactly like the root ratio; Workspace Persistence v1 stores the preferred value, not a temporarily constrained effective ratio

### Recursive Secondary tree

`secondaryTree` is `null` (no Secondary), a bare `{ type: "leaf", tabId }` (exactly one Secondary tab — the common case), or a `{ type: "split", id, axis, ratio, first, second }` node whose `first`/`second` children are themselves leaves or splits. Split-node IDs are stable per-runtime keys (DOM reuse, resize ownership, focus, targeted mutation) — never array index, DOM position, or a child's tab ID. They are in-memory only; Workspace Persistence v1 stores topology, axis, preferred ratio, and leaf tab IDs, then assigns fresh split-node IDs on restore.

A recursive DOM renderer mounts exactly one stable host per visible leaf (keyed by `tabId`) and one split container + separator per split node (keyed by `split.id`), reconciling rather than rebuilding: an unrelated leaf's host and TabContext survive any sibling being split, closed, hidden, resized, or promoted to Main elsewhere in the tree. Removing a leaf normalizes the tree — a split node left with only one child is replaced by that child, repeated upward as needed — so the tree never carries a redundant single-child split node.

### Workspace drag and drop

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

### Workspace persistence

Workspace logical state is persistent; workspace runtime state is ephemeral.

`frontend/js/workspace-persistence.js` is the only workspace module that may read or write `localStorage` or the workspace IndexedDB database. It serializes the existing workspace state machine; it is not part of that state machine. Other workspace modules (`workspace-tabs.js`, `workspace-tree.js`, `workspace-tiling.js`, `workspace-split.js`, `workspace-drag.js`, `tab-context.js`) stay storage-free and notify persistence after a successful canonical mutation. Writes are debounced (~200 ms) and flushed on `pagehide`. Pointer-move layout clamping must not write; user-committed canonical ratios may.

Storage key: `prks.workspace.v1:<scope>` (explicit schema `version: 1`). The stored layout is the typed model in `frontend-app/src/workspace/persisted.ts`, shared by this autosave and by named workspaces. The autosave is last-writer-wins for one account on this browser profile. There is no `storage` event sync, live multi-window merge, or server-side workspace copy. Named workspaces announce each committed write on the BroadcastChannel `prks-workspaces:<scope>`; other pages of the account then read their list and their link again, never their open layout.

Every workspace name carries the browser scope key `<instance>.<library>.<user>` (`frontend/js/browser-scope.js`), so one account never reads, lists or writes another account's layouts on a shared browser. Startup restores before the session read answers, so the key is the last confirmed scope that `browser-scope.js` copies to `localStorage` (`prksLastConfirmedScope()`, with the time of that confirmation and the account's device choice). On a shared device (the copy says the account's device choice is not trusted) a page restores the copy's layout only in a tab whose session read already confirmed that account (`prks.workspace.shownScope.v1` in sessionStorage), so an offline start in a new tab shows no account's layout. A page without a key restores, lists and writes nothing until it binds a scope, and then takes that scope; when that scope already has a saved layout, its default layout never replaces the saved one: the page reloads once when the reload restores it, and otherwise stores no layout. Until the session read confirms the key, a page writes no layout and opens no workspace database, so a change made meanwhile waits and never goes to another account. A page that restored one account's layouts but binds another account, or none, drops them and reloads; `sessionStorage` `prks.workspace.leftScope.v1` keeps that tab from restoring the same confirmation again; a later confirmed sign-in of that account restores its layouts (without `sessionStorage` a page restores no layout). A scope that retires (sign-out, or another account signing in) stops every read and write of the page. A sign-in on the page records the new account's key before its reload, so the reload restores that account's layouts. Layouts stored before scoping are never read or deleted.

Persisted:

- tab IDs and tab order
- canonical tab routes
- Main tab ID
- logical Secondary tree (topology, axis, preferred nested ratio, leaf tab IDs)
- preferred root `mainSplitRatio`
- split shown/hidden (`mode` stacked vs tiled, with the tree preserved when hidden)
- the focused pane, when it is a visible Secondary leaf (otherwise focus restores to Main)
- cached tab title and icon (display hints only)

Not persisted:

- TabContext / mounted status / DOM / route generation / AbortController / timers / requests
- editor instances, dirty flags, draft buffers, Research Notes / private-note save state
- PDF, graph, playlist, right-panel, and focused-entity runtime
- pointer/drag state, ResizeObserver instances, effective constrained ratios, `narrowFallback`
- contextual Back/Forward history (each restored tab starts as `history = [route]`, `historyIndex = 0`)
- split-node runtime IDs (fresh IDs are assigned on rehydrate)

Startup restores before the first normal workspace mount: read + validate the snapshot atomically, build logical workspace state, reconcile the current URL, then mount only currently visible leaves. Restored parked tabs and hidden Secondary leaves stay state-only and must not fetch; warm runtime state is never restored. The current startup URL outranks a stale persisted Main route: keep a valid restored workspace where possible, but make Main represent the opened hash and never silently redirect back to the stored Main. `narrowFallback` is recomputed from the live viewport; a wide layout stored on a wide display remains logically intact when reopened narrow, and the preferred ratios return when the viewport is eligible again.

A corrupt, unknown-version, or contradictory snapshot is discarded (the invalid `localStorage` value is removed) and PRKS bootstraps from the current URL. localStorage unavailability, quota errors, and serialize failures leave the running workspace intact and must not break navigation. Restored titles render through existing safe text paths (`textContent`); mounted routes refresh metadata normally.

Workspace persistence is not an alternative store for Research Notes, private reminders, PDFs, or other feature data. Those keep their existing backend save paths.

**Named workspaces.** Each saved workspace is one IndexedDB record holding a name, a save time and one stored layout; `workspace-persistence.js` owns them too. Names are unique ignoring case. The **Saved workspaces** icon button in the workspace tab strip (beside Workspace overview) and the palette command **Saved workspaces** open the **Workspaces** dialog (`#workspaces-modal`, a `ModalHost` dialog): a name field with **Save workspace** (Enter saves), then the saved list. Each row is the workspace name as a button that opens it, with its tab count and save time, followed by small ghost **Update**, **Rename**, **Duplicate**, **Archive** and a quiet-danger **Delete**. Rename and Duplicate use the shared prompt; Update confirms with **Update workspace**; Delete confirms with **Delete workspace**; Archive does not confirm. An empty list shows the compact empty state. Typing a saved workspace's name in the palette offers it in a **Workspaces** section.

The **active workspace** is the one last saved, updated or opened. Its row button carries `aria-current="true"` and an **Open now** prefix in the meta line, and the tab-strip button's label and title become "Saved workspaces (open: <name>)". Each debounced autosave that changes the stored layout also writes it into the active workspace and its save time, under the revision rule below. Opening the active workspace again changes nothing and says "Workspace “<name>” is already open." A switch unlinks the active workspace while the layout is replaced, so no intermediate state reaches either workspace; a cancelled or failed switch relinks the previous one only while it was not archived or deleted meanwhile. Deleting or archiving a workspace, or a missing value, unlinks it in every tab; a damaged value stays linked but is never overwritten. Restoring an archived workspace does not relink any tab: it stays unlinked until it is opened or saved again.

**Workspace storage and concurrency.** `workspace-persistence.js` keeps these rules:

- Named workspaces live in the IndexedDB database `prks-workspaces-v1:<scope>`. Store `records` holds `{id, record, writer, rev}`; store `obligations` holds a change a damaged record could not take. Every read, check and write runs in one readwrite transaction over all stores, so the writes of all pages are totally ordered. A transaction body starts before its transaction does: a check of page state or `localStorage` that the transaction depends on MUST follow its first request.
- Each record has a revision `rev` and a writer `{page, seq}`: the change its layout came from. Save and Update write a new writer and the next revision unconditionally. Rename, Archive and Restore keep both.
- An autosaved change carries the revision its page last saw (`base`). It applies only to a readable, unarchived record of its archive count whose revision is still `base`, or whose writer is an earlier change of the same page. Otherwise another page saved since: the change is dropped and its page learns the newer revision. So an older change retried late never replaces a newer save, and no clock decides the order.
- A page learns a revision when it links the workspace, when its own change is decided, when its own transaction reads the workspace, and when another page announces a commit. Every transaction that writes another page's change (a settled obligation or a replayed entry) announces it once it commits, whatever started it: page start, link, read, duplicate, archive or an autosave. When two pages change one workspace without seeing each other's change, the first commit wins.
- Archive, Restore and Delete are single transactions. Archive first writes the changes this page still owes the workspace, and its transaction applies every write-ahead entry other pages hold when it runs, so the archived value holds the newest layout. A change this page schedules before the archive transaction runs is written first, and the archive runs again after it. A change of an older archive count, or to a deleted workspace, is refused and its page unlinks. An autosave never undoes Archive, Restore or Delete.
- A page decides its changes one transaction at a time and keeps only the newest undecided change for each workspace. A failed transaction keeps the change; the next flush or edit tries it again.
- Before its transaction starts, each change is written to `localStorage` as its page's write-ahead entry `prks.workspace.unsaved.v1:<scope>:<page>:<seq>`. A decided change removes its entries. On `pagehide` the autosave, the link and the entry are written synchronously; the transaction may not complete. Every page start, and opening, duplicating or archiving a workspace, first applies the entries other pages left, under the same revision rule. Archive, Duplicate and each read of a workspace to open apply them in the transaction that reads the workspace, so an entry written until that transaction starts is never missed.
- Opening, duplicating and archiving a workspace refuse while a change owed to it cannot be written. Opening then says "“<name>” was not opened: its latest changes could not be saved. The browser’s local storage may be full." Opening checks again as the layout commits, after the leave prompt: a change saved meanwhile cancels the switch, and one that still cannot be saved refuses it. While that check runs the page takes no input (`inert`), so each tab is asked to leave once and no draft starts unseen. A switch started meanwhile wins: the earlier one destroys no tab. The link then takes the revision of that last check, so the opened layout, with any skipped tabs, never replaces a save made after it.
- A page refuses to unlink, switch, archive or save as another workspace while its own change to the linked workspace cannot be written. Before the link changes, a change scheduled while those writes ran is written too.
- Save and Update take the layout when they start. A change made while they run comes after them and goes to the workspace they link.
- A refused switch saves into the workspace it returns to only a layout that changed while the switch waited, and only over the revision it left; an unchanged layout never replaces a newer save from another page.
- When the read that links a workspace fails, the link rests on what the switch already checked: the revision it opened, or the link a cancelled switch set aside. The next change checks it under the same revision rule.
- A damaged record is never written, listed, archived or deleted. A change to it is stored as its obligation, with its base. An obligation of a later archive count refuses the change. On the same count, another page's change over the same or an older base is dropped, so the first change over a revision stays owed. The obligation applies, under the same revision rule, in the first transaction that reads the record again. A page whose change became an obligation may leave.
- `prks.workspace.active.v1:<scope>` holds `{id, layout, archives}`: the page's workspace, a tag of the autosave text written beside it, and its archive count. It is written only together with that autosave. Startup links the workspace only when the tag matches the restored autosave, the archive count is current, and the record holds the restored layout once the entries closed pages left are applied. So a layout another page wrote, or a fallback start, never autosaves into the workspace. A startup URL that changes Main is a change to the restored layout, and once linked it autosaves into the workspace like any navigation. The link is written only beside the page's own autosave; when another page wrote the autosave since, that page's pair stays.
- A storage failure never reports success: an action that depends on a change that could not be written refuses, and the dialog reports the failure.

**Archive** sets `archived: true` on the stored value and counts the archive in `archives`; a stored link names that count, so a link from before an archive never applies after a restore. Update refuses an archived workspace with "That workspace is archived. Restore it first." Archived workspaces leave the main list, the palette section and cycling, and appear in a collapsed `<details>` **Archived (n)** list below it, each row with the name as plain text, its meta line, ghost **Restore** and quiet-danger **Delete**. Names stay unique across both lists.

**Ctrl/Cmd+Alt+]** opens the next and **Ctrl/Cmd+Alt+[** the previous non-archived workspace in list order, wrapping; with no active workspace they start at the first or last. The handler matches `event.code`, so the keys work on every layout, and ignores text fields, editors and open modals. The palette commands **Next saved workspace** and **Previous saved workspace** do the same, and a hint below the list names the keys when there are two or more workspaces. With nowhere to go the status line says "No other saved workspace to switch to." or "No saved workspaces yet."

Opening a named workspace replaces every open tab through the batch leave preflight, so a dirty draft asks first and **Keep editing** changes nothing. Tabs whose record the server reports deleted are left out before the switch, and the workspace status line and live region report what was skipped ("Opened workspace “Thesis”. Skipped 1 tab whose item was deleted: …"). An unreachable server proves nothing, so every tab opens. When the opened workspace cannot be linked (archived or deleted meanwhile), the status line says "Opened the layout of “<name>”, but later changes will not be saved to it: it was archived, deleted or could not be read. Open it again." A named value that does not parse (damaged, or an unknown version) is never listed, never removed and never replaces the open layout or the autosave.

### Chips, tags, and badges

Three different concepts. Do not use them interchangeably because everything is small. All remain predominantly square.

| Class | Meaning |
| --- | --- |
| `.prks-tag` | Actual research/library tag. May have user/domain color via `--tag-accent`. |
| `.prks-chip` | Compact interactive selection/removal item. |
| `.prks-badge` | Non-interactive categorical/status metadata. |
| `.prks-nav-attention` | Non-interactive nav attention count (inbox / sync queue). Not a tag or chip. |

**Reading status and document type** have one look each, on cards, in lists, in Search, in Details and in the PDF toolbar:

- **Reading status** (`PrksStatusBadge`, `.status-badge`): a square, tinted badge with the symbol of the status and its name in normal capitals. It is the stronger of the two.
- **Document type** (`PrksDocType`, `.prks-doc-type`): plain text after a small square in the colour of the type (`--doc-type-color`). Never fill, round or capitalize it.

Symbol, name and text carry the meaning, so both read without colour. Details may set the status through its control; the look stays the same.

Nav attention badges stay restrained: show only when the count is a known positive finite number. Hide when unknown (do not show “0” as a stand-in for unread). Prefer Processing and durable-sync queue cues over decorative counters on every nav item.

### Status language

Semantic states: `neutral`, `active`, `success`, `warning`, `danger`/`error`, `info`.

Application operational states:

| State | Today | Visual |
| --- | --- | --- |
| loading | used | `.prks-state--loading`, progress bar / spinner + text |
| saving | used | status text + optional icon |
| saved | used | calm success text, not a toast takeover |
| error | used | danger + icon + text |
| empty | used | compact `.prks-state--empty` |
| warning | used | warning + text |
| offline | used | calm, not destructive; icon + “Offline” (`.prks-connectivity-indicator`) |
| stale | used | visible but calm; cached data remains readable (`.prks-offline-banner`, “Offline · cached 18:42”) |
| feature missing | used | the offline pill's look, one per feature, in the top bar for the whole visit: “Opens online only” (no service worker), “Edits cannot be saved” (no IndexedDB); the notices share one button that opens a popover with the full sentence of each, which is also its screen-reader text and the Settings → Diagnostics text; at least 44px tap area under `(any-pointer: coarse)` that overhangs the top bar padding, so the bar keeps its height; icon-only in a narrow main column (see Documented exceptions) (`.prks-feature-notice`, `docs/https.md` “Browser features”, gallery “Offline / PWA”) |
| queued | used | not styled like error; “N changes queued”, and the reason it waits: “Waiting to sync”, “Offline · saved locally” or “Signed out · saved locally” (`prksUnsentStatus`) |
| signed out | used | calm, not destructive; “Signed out” in the pill's look and a **Sign in** button in the top bar; in a main column under 720px only the button shows |
| syncing | used | “Checking…” / “Syncing…” |
| conflict | used | warning/danger with icon + “Conflict” |

**Session end:** When the session of an open page ends, the sign-in dialog opens
over the page, once in each window, after the user pauses typing. The page stays
as it is behind the scrim: tabs, text and scroll position. The dialog fills in the
login and offers **Not now** and **Copy my text** (everything written here that the
server does not have). One sign-in ends the wait of every window, and the waiting
changes are sent. Only panes that opened after the last good answer load again.
Another account loads the page again. After a refused password the dialog also says
whom to ask when the account was disabled or removed; the server itself does not
tell that apart from a wrong password.

Only implement operational states that exist today. Offline connectivity uses
`offline` and `stale` for the disposable read cache. Durable local-first edits
use `queued` / `syncing` / `conflict` on editors and in Settings → Diagnostics
(`prks-local-v2:<scope>` outbox). Do not invent a parallel visual system for sync UI.

An editor shows a refused Save or Delete in its own status region below its
actions (`PrksEditStatus`), never in a modal alert. A `conflict` (another edit
or delete got there first) is calm message text led by the `.prks-op-conflict`
dot and “Conflict”. Any other refusal is danger text led by the danger dot and
“Error”. The Research Notes and Reminders save lines repaint their message from
its catalog key, and that message already starts with “Not saved:”, so the dot
alone leads it there: a conflict stays calm text after the conflict dot, and a
refused or failed save is danger text after the danger dot. The Reminders
line keeps Saved and Drafting in its quiet tertiary text.
The region stays mounted as a polite live region and is cleared when the
editor opens again or the next Save starts. The Person Group and Playlist
editors use it. When Edit itself cannot open, the same line shows under the
Edit button.

A create or delete the server refuses after its dialog closed is named on the
page where the item belongs (`.prks-refused-changes`, a polite live region at
the top of each pane). Each line is danger text led by the danger dot and
“Not saved”, then the change and its reason in Diagnostics' words; at most
three lines, then a count, then `Review in Diagnostics`. A refused delete names
the item as the user saw it when they deleted it. An index page names
every refusal of its family; a detail page names its own entity and, for
Folders and Groups, a refused create placed inside it. A Work page names a
refused move of the Work to a Folder or Playlist, and shows the place the
server has. A refused create is not an entity: lists and pickers leave it out
until Diagnostics discards it.

The sync cue and Review in Diagnostics focus Offline cache and sync and refresh its list on repeat visits. Each change keeps its description, ID and status together, with recovery actions below. Refresh sits beside the heading and the cache explanation stays with Clear offline cache.

Show conflicts before routine sync traffic. Every unsent change offers **Copy text** with its whole value, or the whole change for a create, because its row shows a bounded preview only. For file metadata revision conflicts with two complete short values, put **This device** first and **Server** second. Highlight the changed words, or the changed segment of a URL or identifier, as the inline Work conflict does. Keep **Use mine** and **Keep server** beside their respective values and confirm either choice. Stack the pair when the available width is 480 px or less. A partial preview never offers an overwrite. A merged file or person has a destination ID only. Show the local edit with **Copy text**, the kept record with **Open file** or **Open person**, and a separate confirmed discard.

Rules:

- icon + text when important
- color is supplementary
- queued is not styled like error
- offline is not automatically styled as destructive
- stale cached data is visible but calm

### Empty / loading / error

```text
.prks-state
.prks-state--empty
.prks-state--loading
.prks-state--error
.prks-state--warning
```

An empty state contains at most: optional icon or one picture of the shared set (200 × 140), short heading, short explanation, up to two actions. A picture is only for a state that fills the page area. Keep every other state compact.

- `PrksPictureState` is the state with a picture, and `PrksPicture` holds the shared set. The picture has no text and is hidden from assistive technology. In a narrow or short area only the text stays. "Stop animations" shows while a picture moves, unless the person turned off its switch in **Settings → General → Animations**. The switch is on by default, holds for one device and changes only the button. A page without a signed-in account always shows the button.
- `PrksPageState` is a page that has nothing to show: `offline`, `unsaved` (not on this device), `missing` and `failed`. It names what is missing, gives the reason and the time in one quiet line, and offers the next step. An offline page loads by itself when the connection is back.
- `PrksEmptyLibrary` is the state of every file list in a Library without files. A list that is empty for another reason uses its own short text.

A Details editor that waits for its data shows an empty status line of one row, and “Loading …” after 300 ms. It says “not available offline” only when PRKS cannot reach the server. A read that failed for another reason says that it could not be loaded and how to try again. An empty list (“No tags yet”) needs an answer from the server or this device.

`.prks-inline-message` remains valid for compact in-flow messages (form feedback, “not found”). Prefer `.prks-state` when the message *is* the page content. Tones: neutral (default), `--error` (danger text), and `--warning` (warning text) for a calm in-flow caution such as Research Notes “Not protected if the browser closes”. `PrksInlineMessage` exposes these as `tone`.

### Dialogs

One visual family: modal, confirm, destructive confirm, alert.

An alert that arrives while another confirmation, prompt or alert is open waits until that one closes, so typed text is never lost. Alerts that wait show one after another.

They share scrim, panel, header, body, actions, focus behavior, and spacing.

Do not maintain visually separate systems for normal modal, confirmation, unsaved confirmation, or feature-specific modal unless behavior truly differs.

All dialogs that make or link a record (New File, New Folder, New Playlist, New Person, New Group, Save View, Link Person to Work) have one layout: an icon, a title and a close button in the header, the fields in the body, and a footer with Cancel and one primary button at its right end. The footer stays in view while the body scrolls. Record names are in Title Case in titles and buttons: New Folder, Create Folder. A field that must have a value has the `Required` marker; a field without it is optional and its label does not say so. Leave the form pane unclipped so the padded dialog can scroll and the full focus ring stays visible. Close, Cancel and Create have at least 44 px touch targets.

A Project, Concept, Position, Argument or Stance needs only its name, so it is made from a text prompt with the same parts: a close button, a visible label with the `Required` marker, Cancel and Create at the right end. An empty name stays in the prompt with `Name is required.`, and typed text is never dropped without a question.

**After a create**, the new record opens. An Argument or a Stance opens in its edit form with the caret in Main text, because a name alone says nothing. Cancel there closes the form and keeps the record. Start each fresh opening at the top with the first field in view. Keep the scroll position when returning to a covered draft. Keep parent selection instructions beside the picker. In New Person both date fields refer to the same visible format hint.

**File and person merge previews** replace the picker after selection. Show the record to keep first, followed by the record that will be removed. **Change target** returns focus to search and clears decisions for the previous pair. Two files are told apart by what they hold: the result list and both sides of the preview show a small picture, people, year, type, the date added, the folder, and the pages, words of notes, highlights and tags. The open file has the badge `This file`. The ID is behind **Details**. **Swap** exchanges Keep and Remove and clears the decisions. When the file to remove has more notes and highlights, a message suggests Swap; PRKS never swaps by itself. Keep the final action reachable while reading. File differences require explicit answers. Show the completed count and let **Next choice** focus the first unanswered field without making a selection. In a person merge the preview determines which values are discarded. Present them alongside the kept values as read-only text.

**Profile template** opens on the editable JSON. Keep the field guide one tap away and preserve edits while switching views. Scroll long content inside each view so the controls stay within reach. Label both copy actions explicitly. Apply fills the profile editor for review. Only Save there writes the changes.

**Link Person to Work** opens with focus on the missing choice. A profile supplies the person, so start in File. Otherwise start in Person. Keep both result lists closed until the user interacts. Show all eight roles as labeled buttons, in two columns on small phones. After a person is selected, offer their aliases and a tappable row for entering a different name on this file. Clear that credit when the person changes.

Outside a modal, Escape in the Files for Processing search field clears the query first. Escape with an empty field or elsewhere in the finder closes it and restores focus to the opener.

Escape uses that same lifecycle, not a per-modal key handler. The topmost layer wins: an open confirmation or unsaved-change prompt consumes Escape and leaves the underlying modal open. Inside a modal, an open doc-type menu, New File result list or New File `Name on file` panel is its own layer (closing the panel returns focus to its row's `Name on file` button). A pristine modal closes. A create dialog, the Saved View editor or Link Person to Work with changed fields asks before anything is discarded. Backdrop and the header close control use the same `requestModalClose` policy. After the modal closes, focus returns to the control that opened it when that control is still in the document. Opening New Person for a create starts from a blank form; editing an existing person still loads that person's profile in the right panel. New Folder and New Group start blank too: closing either dialog drops its draft, and an opener that means to prefill it (a typed Folder Library query, a Work's folder picker) writes the prefill as it opens. New Folder, New Person, New Group and New Playlist move focus to their first field when they open. Enter in the name field (Folder Title, Person First or Last name, Group Name, Playlist Title) presses Save, and Ctrl/Cmd+Enter anywhere in the dialog does too; Enter in a textarea is a new line. The New Folder and New Group parent pickers use the shared combobox keyboard model below. Text typed there but never picked is a query, not a parent: leaving a field that held no parent, or saving, shows `Pick a parent folder from the list, or clear this field.` (or `…parent group…`) inline and focuses the picker. A new parent group is an explicit `Create group "…"` row. Saving New Folder opens the new folder in the tab that saved it, as New Group, New Person and New File open what they create; saved from the Folder Library root it stays on the library, and a folder made from a Work's folder picker is attached to that Work instead. A multi-line text prompt (a Concept Definition, a list of aliases) follows the unsaved-change policy: Escape, the scrim and Cancel ask before they drop changed text, and Ctrl/Cmd+Enter saves.

Destructive action uses the danger visual treatment, not ordinary accent primary.

Close controls are `.prks-icon-btn`.

### Page numbering

The Page numbering dialog (`#page-labels-modal`) edits the page labels of one PDF. It is a feature dialog in the Vue modal host.

- The dialog states the PDF page the reader is on and its label.
- Each range has **PDF page**, **Prefix** (**Text** for text-only labels), **Start at** and six **Numbers** samples. Use one radio group per range. Keep × at the end of the input row and name it for the starting PDF page. On phones the samples sit below the fields.
- **Number from here**, **Label this page** and **Add range** are secondary buttons above the ranges. The first has the initial focus.
- **Preview** lists what each range labels (`PDF pages 5 to 12: 1 to 8`). It changes with each edit and before a save.
- A row error is inline under its row and disables Save. A quick action keeps a row with an error as typed. Labels on more than one page are a warning, not an error.
- **Use the labels of the uploaded PDF** and **Remove all ranges** are secondary buttons under the preview. The first shows for a saved custom numbering, for a PDF whose own labels PRKS shows, and for a draft that does not ask for the labels of the uploaded PDF. It is an intent: only a draft taken from the uploaded PDF and left as taken saves as those labels. **Remove all ranges** always saves an empty numbering, also when PRKS shows no labels of the uploaded PDF. It stays available until the draft is that empty numbering, because a PDF can hold labels that PRKS does not show.
- **Remove**, **Remove all ranges** and **Use the labels of the uploaded PDF** change the draft only. **Save** is the one action that stores it, and the uploaded file keeps its own labels. None of them is a destructive action, so none takes the danger treatment.
- Every save writes the labels into the stored PDF. The dialog states this in one secondary line. It MUST NOT offer a control to turn the write off.
- Save is the one primary button. A refused save shows the reason inline and keeps the draft. A save that lost a race reads the current numbering and says so. A save without an answer reads the numbering and reports what PRKS holds. The save counts as stored only when PRKS holds the same kind of numbering for the same PDF: the labels of the uploaded PDF for that intent, or a custom numbering with the same ranges. A server failure (status 500 or higher) and an answer the editor cannot read count as no answer.

### New File / Work creation

Creating a Work is a short primary workflow with optional depth, not a database form. Production creation goes through `#work-modal`. A PDF streams to Files for Processing under one upload key per opening and file, the form writes the item's whole draft, then imports it into the chosen Folder. A YouTube Work and a Work without a file use durable `CREATE_WORK`. Do not duplicate these paths, and do not add a "quick add" API: essentials and enrichment are one submit.

**Entry:** One ribbon control (`#prks-ribbon-create`). Primary click opens New File. The chevron menu and the Create button of the phone bar list every record that can be made: New File, Book on paper (New File with the source On paper), New Folder, New Playlist, New Person, New Group, New Project, New Concept, New Position, New Argument, then Import PDFs or citations. Each starts the same dialog as the button on its own index page. A Project, Concept, Position or Argument that starts while a Work is open opens in a new tab in front, so the Work stays where it is; from any other page it opens in the current tab. Do not keep a second permanent `New…` button. Command-palette create commands remain available.

**Essentials first:** The first screen holds only what establishes the Work: Source (`Required`; compact PDF / YouTube / DOI or ISBN / On paper toggle beside the section title, on a phone below it in two rows, a segmented radio group (`role="radiogroup"`; arrow keys and Home/End move the choice, one tab stop) and a one-line drop target, the YouTube URL, the DOI or ISBN with **Look up**, or the ISBN, place and date of a book on paper), Title, Folder (`Required`), Document type + Year on one row, and a one-line People adder. At a ~1280×800 viewport every essential and Create File are visible with no scrolling. Requiredness uses `.prks-field__required`, never placeholder text alone.

**Enrichment on demand:** Everything else sits in two `Optional` disclosures that start collapsed on every fresh open: **Publication details** (PDF: published date, original URL, publisher, location, edition, journal, volume, issue, pages, ISBN, DOI, thumbnail page; DOI or ISBN: the same without original URL and thumbnail page; YouTube: channel, date published, accessed date) and **Tags, status & notes** (YouTube adds Playlist, and the summary says so). Do not remove fields; hide advanced ones until opened. Collapsed disclosure content is not keyboard-focusable (`inert`). A collapsed disclosure shows `N set` when it holds values, so nothing entered is silently out of sight. Opening/closing, switching sections, and validation never clear a value. An error on a field inside a collapsed disclosure opens it before focusing the field.

**People:** No role surface appears before there is a person. Picking a person from the search (pointer, or ArrowDown/Enter) adds them at once as Author — or the first role they do not already hold — as a compact row with its own role `<select>` (all New File roles), a `Name on file` control, and Remove. `Name on file` opens the one shared credit picker (aliases, override) under that row, so `credit_name` keeps its existing semantics. A duplicate person+role is refused inline at the row. `Create new person` adds the typed person the same way, with a `New` badge: they exist in the form only, and Create File saves them together with the file, so a closed form or a removed row leaves nobody in People. Link Person to Work follows the same rule. Enter in the search picks the first real match and creates only when nothing matches. Before a new person joins a form, and before New Person saves, PRKS checks People for a Person whose name or alias has the same identity key (case, Unicode form and spacing ignored). On a match a non-destructive confirm, `Create another Person?`, names up to three matches with their roles and dates and offers `Create anyway` or `Cancel`; Cancel keeps the draft. New Person asks about a similar name too, and its main action opens the existing Person. When People cannot be read, the create goes ahead without the question. Like the Folder field, text typed in the People search but never picked or created is a query, not a person: Create shows `Pick this person from the list or create them, or clear the field.` inline (and focuses the search when it is the first error); editing the search retracts it.

**Comboboxes:** Folder, People, Tags, and Playlist results support ArrowUp/ArrowDown and Enter; the first ArrowDown lands on a real match rather than a `Create…` row. **A field that holds a choice** selects its text when it gets the focus, and its list opens unfiltered, the present choice first and marked with a check, up to the limit of that list (80 Folders or Groups, 40 Playlists); the rest is found by typing. A choice that is no longer in the list filters on its text instead, so Enter never swaps in another row. Typing replaces the text. Escape, or leaving the field without a pick, puts the choice back; a query in a field that held no choice stays and shows its error; the clear button, or leaving an optional field empty, removes it. A press on Save with a typed name that was not picked is refused, so that the old choice is never used in its place. An open result list is its own Escape layer, like the doc-type menu: the first Escape closes the list, the next follows the modal lifecycle. Work Tags, Folder Tags, and each Processing card's person, tag, and folder search use that same combobox: ArrowUp/ArrowDown, Enter selects or creates, Escape closes the list, and pointer and keyboard commit through the row's own action. The Folder search in a file's Details creates only from the marked `Create folder "…"` row, because that also moves the file: Enter without a marked row and without a match creates nothing and says how to create.

**Source state:** The current source type and the selected file or URL stay visible. A selected PDF uses a compact filename/size/Change chip, not an oversized empty drop target. Switching the source clears the other sources so a hidden value cannot be submitted. Video sources are YouTube-only today (`youtube.com`/`youtu.be`, matched by explicit hostname, not substring); the URL is validated client-side and authoritatively server-side before a Work is created.

**DOI or ISBN** makes a file without a PDF. **Look up** asks one service once and fills the empty fields of the form; what somebody typed stays, and another number takes back what the last look-up filled in. The answer stands under the field with its title, people, year and journal. A file the library has already is named there instead, and no service is asked. An unknown number, a service that does not answer and a missing connection have messages of their own, and the form can always be filled in by hand. Title is the one required field.

**On paper** makes a file for a book on a shelf. The ISBN is typed, or read by **Scan the barcode**, the one filled button of the row; the scan looks the number up at once. The camera picture stands above the field with a frame, a line that says that the picture stays on this device, and **Stop**; Escape stops it too. Without a camera or its permission one line says why and asks for the number. On a touch screen the dialog opens with focus on the scan button, so the keyboard does not cover it. **Where is it?** is free text and offers the places used before; **Borrowed until** is a date and may stay empty. The page of such a file says `On paper · Home, shelf 3 · borrowed until …` where a PDF would stand, and its card says `On paper`: neither says that a file is missing. Edit metadata has the same three fields for every file, a PDF file included. Clearing the `On paper` box clears the place and the date.

**Cite** in the selection bar copies or downloads at once, so its sheet has Close and no Apply. Before a copy it names the selected files that have no author or editor, year or title, each with a link to the file and what is missing. It informs and never blocks: such a file can still be cited.

**New Folder** opened from the create menu or the palette on a Folder page starts with that Folder as its clearable Parent, which does not count as an unsaved change. On any other page the Parent is empty.

**Editing a Folder.** The pencil beside the Folder title turns the title and the description into fields in the same place. Enter in the name saves, Ctrl/Cmd+Enter saves from both fields, and Escape or Cancel closes them. Cancel, leaving the page and a reload ask before changed text is lost. A name that another Folder at the same level has shows the New Folder message and cannot be saved. When the Folder changed elsewhere meanwhile, the fields stay open, say what the value is now, and Save replaces it. The new name shows at once in the tree, the tabs, subfolders and the Details of files, also offline.

**Folder:** The default destination reads `Uncategorized`, matching what the server actually stores for an empty `folder_id` (`ensure_default_uncategorized_folder_id()`) — never `Library root`. Free text typed into the folder search is a query, not a selection; only an explicitly chosen result or the explicit default commits a destination. An uncommitted query in a field that held no choice shows its inline error when the field is left, blocks submission, and focuses the field. A destination that no longer exists is refused before anything is created (`FOLDER_NOT_FOUND`) and reported on the Folder field. New File inherits its folder context from the focused TabContext's route (`prksFocusedRouteRecord()`), not from `window.location.hash`; a focused pane that isn't a Folder defaults to Uncategorized rather than inheriting Main's folder.

**Actions:** Sticky modal footer keeps Cancel (secondary) and Create File (primary) visible while the body scrolls. The dialog has a stable height, so content that appears (a YouTube preview, a People row, an opened disclosure) scrolls the body rather than moving Create under the pointer. Create File is the only prominent submit; Enter in Title and Ctrl/Cmd+Enter anywhere in the dialog press it. Duplicate submit is blocked (`Creating…`). Recoverable validation stays inline (`aria-invalid`, `aria-describedby`), appears when an obviously invalid field is left (folder query, YouTube URL, dd/mm/yyyy dates), focuses the first invalid control on submit, and preserves entered metadata. A create refused before the PDF upload stored anything says `Nothing was saved.` A refusal after the upload says the PDF stays in Files for Processing. A Folder or Person deleted before the draft write or the import is refused on its field; a Tag deleted meanwhile refuses with a message. The import names the draft revision the form wrote: a draft another tab edited meanwhile is written again once. When the queue imported the PDF from another draft (another tab's import, or an earlier press whose fields changed since), the form stays open and says so; it never opens that Work as its own. A PDF create whose answer was lost says `PRKS did not confirm the file. Press Create File again to finish. It will not add the PDF twice.`; the next press reuses the same upload key and finishes the same Work. Tags, People and the Folder commit with the Work in one import. Success closes the modal and uses `prksNavigate` to the new Work.

The PDF goes up as soon as it is chosen, so that PRKS can read its details and Create File is quick. Change and Cancel take that upload back out of Files for Processing. A failed early upload is silent: Create File sends the PDF again and reports what is wrong.

Processing Inbox stays a separate workflow on the same queue. This dialog is not a post-creation PDF attach flow.

**Files for Processing** lists its queue beside the open file, and the PDF of that file beside its form. In a narrow pane the queue is a short vertical list above the file, never a sideways strip. Every row has the same height: a picture of the first page (an empty sheet of the same size until there is one), the file name, and a second line that tells the files apart: the draft's title, else the PDF's own title, else the first line of its text, else `Scan, no text`. Names and second lines take one line each and are cut at the end; the open file shows its name in full. A file has one selection checkbox, in the queue. A single file has no queue, so its card has the checkbox; a queue that falls to one file stays, so that the form keeps its place. The page keeps Find next to Previous and Next. Search the loaded PDFs by filename or live draft title, author and year. Selected and Unsaved filters can be combined. Hide batch actions while browsing matches and keep all edits and import choices intact. The unsaved count beside a blocked import opens the affected drafts, or goes straight to the file when only one needs saving. On touch screens, open the finder without summoning the keyboard. Enter opens a sole match, focuses the first of several results or stays in the field if there are none. Load more keeps the query and filters. Label the match count separately from the queue position.

**A file and its PDF:** The PDF opens by itself and stays open from file to file. With room for the queue, the form and a readable page, the page is as high as the window: the queue, the form and the PDF scroll on their own, and Import, Save draft and Delete always stand under the form. Without that room the open file has the tabs `Details` and `PDF`, the actions stay at the bottom edge of the window, and the choice of tab holds for the next file. Text marked in the PDF offers `Use as title` and `Use as author`. After an import the next file opens with the focus in its title.

**Details from the PDF:** PRKS reads the title, authors, year and DOI that a PDF names, here and in New File, and fills only fields that are still empty. Such a field says `Taken from the PDF. Check it.` until somebody edits or saves it. What was typed is never replaced, and a title that is only a file name, a program name or `untitled` is left out. A protected or damaged PDF says so and can still be imported. In New File an author becomes the one person who has that name, or a new person; a name of several people is left for the user to choose. A DOI from the PDF offers `Look up DOI`; PRKS asks nobody before that button is pressed.

**Already in the library:** New File and Files for Processing look for the file in the library when a PDF is chosen and when typing the title or authors pauses. The same PDF is named under the chosen file, `This PDF is already in your library: …`. The same title is named under Title, `You already have this: …`, and a similar one, `Similar to a file you have: …`, also with other case, accents or a typing mistake, but not when only a number differs (`Part 1`, `Part 2`). Name at most three files, each with people, year, folder and **Open it**, which opens a new browser tab so that the form stays. The message never blocks Create File or Import, and nothing is merged by itself. A file that was added anyway offers **Merge into…** on its own page and in the import list until the message is closed. Without a connection the check does not run and shows no error.

Keep upload progress, rejected files, draft errors and duplicate matches above routine receipts. A queued filename opens its draft without selecting it for import. An imported file says so in its own row, with a check mark and `Open`, for a few seconds and as long as the pointer or the focus is on it; a batch gives one row. Group successful uploads from the latest batch and imported Work links for this visit behind separate counts. Keep a single upload directly available, and up to three imported links once the queue is empty. Name each imported Work by its title. When an import empties the queue, move focus to the link of the newest Work, and leave focus where it is if the person went on to something else. A draft without a title shows the title that the import gives it. Retire an upload receipt after import or removal, but retain duplicate Work links and the merge choice after import. A new drop replaces routine upload receipts and leaves imported links in place. Overlapping drops keep their progress and warnings, even if an older batch finishes last.

**Citation style:** Export settings and Edit metadata use the same direct choices. Keep Chicago author-date and Chicago notes distinct. Show the full name and edition of the selected style and let long names wrap. Choosing a library style saves it immediately. A file can inherit that changing default or pin its own choice through Save changes. Preserve unavailable imported IDs until explicitly replaced. In Settings, put the separate confirmed delete action beside each imported choice.

**Work citations:** In Metadata, put Copy citation beside the style so long entries do not push it out of reach. Show Retry in the same place when formatting fails. Feedback belongs to the displayed citation.

**Processing folder selection:** Each PDF draft shows a folder button with the current name and its ancestors on a separate line. Open it to browse, or search in libraries with more than six folders. The search is the shared combobox (see **Comboboxes**); Escape closes the picker and returns focus to the folder button. Exact names precede prefixes, other title matches and full paths, the same ranking as the parent pickers in Create forms. Browsing leaves the draft intact. Clear folder and reuse of the last destination each take one click.

**Citation files:** The Processing page also takes a `.bib` or `.ris` file (**Import .bib or .ris**). Choosing a file only previews it: every entry is listed with its key, type, authors and year, and the fields PRKS does not import are listed as `Not imported: …`. An entry PRKS cannot read is named with its line. An entry with the DOI or ISBN of a Work in this Library, or of an earlier entry, cannot be chosen; it links to that Work. An entry with the title, year and first author of a Work or of an earlier entry reads `Probably already in this Library: …`, starts unticked and can be ticked; **Select all new entries** leaves it alone. When any entry is known, one line counts them (`3 already in this Library, 5 probably, 0 new.`) and **Show only new entries** filters the list. LaTeX code PRKS does not know stays as written, and the entry names it. **Import N entries** creates the chosen entries as Works with no PDF in Uncategorized, all or none, and links each new Work. When PRKS refuses an import because an entry now matches a Work, the review stays and marks those entries, unchosen; each later refusal adds its entries until the review closes or the file is read again. A file that is not UTF-8 is refused before any preview, with `Save it as UTF-8 and choose it again.` Each import sends an import key. When PRKS does not confirm an import (no answer, a server error, an answer it cannot read), the review stays open with the file and choice locked: **Import .bib or .ris** and the checkboxes are disabled, the error says `PRKS did not confirm the import. Try again: PRKS imports these entries only once.`, and the primary action reads **Try the import again**. It resends the same key, file and entries, so PRKS answers the first import's Works and creates nothing twice. A refused retry keeps the lock, except `IMPORT_DUPLICATE`, which proves the first request created nothing. **Discard** drops the key; the next import is a new one. The key lives in page memory only; a reload loses it (#1656).

### Settings

Settings is task-grouped, not one long scrolling page. `#settings-modal` keeps the fixed header and is the shell for open, close, Escape, and focus return through the shared modal host. The Vue settings surface mounted at `#prks-settings-root` shows a quiet vertical category nav and one scrollable content pane. The nav has three groups, each a `role="tablist"` named by its visible heading: **You** (General, Account, Reading & layout, Export), **Library** (Members, Backup, Storage) and **Technical** (Maintenance, Diagnostics, Deployment). The window has one height for every category, so it never moves or changes size when the category changes; a long category scrolls inside the pane. At phone width the window fills the screen. Inactive panels stay in the DOM as `hidden` + `inert` — never removed/recreated — so operations (an in-flight backup, a chosen restore file, a running maintenance action) and unsaved control state survive switching categories. `activateSettingsCategory(categoryId, options)` (`src/features/settings/navigation.ts`) is the single helper, owned by that Vue surface, that shows/hides panels, updates `aria-selected`/`tabindex`, and drives any category-specific lazy behavior; no per-category logic is scattered across separate click handlers. Category nav supports Arrow Up/Down/Left/Right, Home, and End across all groups with selection-follows-focus.

**Settings shows what the role can use.** A Reader has no Maintenance; a Reader and an Editor have no Members, Backup, Storage or Deployment. Find a setting returns only results from the shown categories. In the categories that every role has, a setting for the whole Library stays readable but not editable for a member who is not an owner, with "Only an owner of this Library can change this.", and owner-only actions and measurements are not shown. The role is read at each opening; when it cannot be read, nothing is hidden and the server still refuses.

**General is the default and stays calm.** It only shows Appearance (theme), Language, Annotation author, and Show help hints — no backup, maintenance, or diagnostics language anywhere in it. Theme and language use normal segmented buttons with visible labels and 44 px minimum height. Show a native language list when there are more than four choices including System default. A language search focuses the active choice without changing it. Annotation author saves in order, shows progress directly below the field and keeps a failed draft available for Retry.

**Account** holds Change password: current password, new password (with the policy as help text) and the new password again, each a `type="password"` field with its `autocomplete` token, and one primary **Change password** button. A refusal shows on its field; success shows an inline status that other browsers and devices were signed out. Passwords are cleared after every answer and when Settings closes. The first activation reads `GET /api/session` for the sign-in mode; in `loopback-owner` mode the panel says there is no password to change and shows no form. Under it, in session mode only, **Signed-in sessions** starts with one line that names the device mode this account chose at sign-in (trusted or shared, #1784). On a trusted device it has a secondary **Sign out of this browser** button and a quiet-danger **Sign out and remove this account's data** button. On a shared device, or while the mode is not known, it has only the quiet-danger button, named **Sign out of this browser**: it removes the account's data, and it signs out at once when nothing is unsent and no workspace is saved; with unsent work or a saved workspace, or either one it could not count, it asks as below with a sentence that this is a shared device. The sidebar's sign-out on a shared device opens Settings on Account and starts that sign-out. Then come the user's live sessions as rows: the device in semibold (the user's own name for it, else "Chrome on Linux", else "Unknown device") with a neutral "This browser" badge on the current row, then the browser and system when the device has a name, "Trusted device" or "Shared device", and the times (signed in, last used, ends at the latest). A compact pencil **Rename** swaps the row's text for a Device name field with help text, primary **Save** and ghost **Cancel**; an empty name removes the name. Each other row has a secondary **Sign out** button; below the rows one Current password field and **Sign out all other sessions** apply to other sessions. Choosing one session before entering the password scopes the form to that session until Cancel or completion. **Sign out and remove this account's data** first reads what this browser holds that the server does not have: queued changes not acknowledged yet, changes kept for review after a Library restore, editor recovery copies, and saved workspaces. It then asks inside the section (no modal over Settings): a sentence that names what is removed (the offline copy, cached PDFs, saved layouts and recovery copies), one line each for the unsent changes and recovery copies with their counts, a line when either could not be read (a known count still shows), and, when either is above zero or unknown, the sentence that removing deletes them. Then a line with the count of saved workspaces, which the server has no copy of (or a line that they could not be read), and the sentence that removing deletes them. The danger button is **Remove data and sign out**, **Delete unsent work and sign out** when unsent work exists or is unknown, or **Delete saved workspaces and sign out** when only saved workspaces exist or are unknown; then a secondary **Review in Diagnostics** (opens the Diagnostics category, where each item can be copied or downloaded) and Cancel. The question itself takes focus, never its danger button, and stays in view while the sections above it load; Enter on it confirms nothing. Confirming signs out like **Sign out of this browser** (every tab may refuse first). Once every tab agreed to leave, it reads the unsent work again: work that was not shown (also work that could not be read before and is readable now, a shown change or recovery copy whose content changed since, and a workspace saved, updated or renamed since) keeps everything, shows a warning with the new counts, and the user confirms again. A page whose account is no longer the one signed in removes nothing and says so. Then it removes every store of the account from this browser and reloads to the sign-in page. When a store stays, the page stays signed out and shows an inline error that PRKS could not remove all of the account's data (another tab may keep it open), with a primary **Continue to sign in**. The list is read on every activation (`GET /api/account/sessions`) and again after each answer.

Above the sessions, in session mode only, **Passkeys** lists the account's passkeys as rows (name, added, last used) with a compact secondary pencil **Rename** and a compact quiet-danger trash **Remove** (each named in its tooltip and accessible name). Rename swaps the row for a Name field with primary **Save** and ghost **Cancel**. Remove asks first inside the row (a sentence that names the effect, a danger **Remove**, and Cancel). The last passkey's Remove is disabled, with a hint to add another first. Below the rows, an optional New passkey name field and a secondary **Add passkey** button ask the browser for a new passkey. **Recovery codes** below says how many unused codes are left and has a secondary **Make new recovery codes**, which asks first (danger **Make new recovery codes** and Cancel, with the sentence that earlier codes stop working). The new codes show once, as a `.prks-recovery-codes` list with **Copy**, **Download**, **Print** and **I saved them**; closing Settings removes them. Adding or removing a passkey and new codes need a recent passkey: when the server asks for one, Settings asks the browser for a passkey and then sends the action again. The same step-up runs before Members changes, a backup download and a restore. A cancelled passkey, a refusal or an authenticator that already holds one of the account's passkeys shows an inline error, and nothing changes.

At the top of the Account panel's session-mode sections, **Security notices** lists what happened to the account since the user last dismissed it, one line per kind with its count and its last time: failed sign-ins, sign-ins with the right password and no second step, sign-ins from a new browser, and changes to the password, passkeys and recovery codes. Under the lines, a hint says what to do if one was not the user, and a secondary **Dismiss notices** removes the lines read. With no notice the section says "No security notices." A failed read shows an inline error with **Try again**; a failed dismissal keeps the lines and shows an inline error.

**Members** (`Library-wide` badge) lists the Library's members as rows: name and login, badges (You, Disabled), a note while a one-time code is outstanding, a role button, then secondary **Reset password** (or **New setup code** while the account has no password) and **Sessions**, and quiet-danger **Disable** (or secondary **Enable**), each with a visible label, and a compact quiet-danger trash **Remove** (name in the tooltip and accessible name). The owner's own row has only the role button. It opens three choices with Apply role and Cancel. Choosing a role never submits it. Add member uses the same choices. Disable and Remove ask first inside the row (a sentence that names the effect, a danger button with the action name, and Cancel); there is no modal over Settings. A code shows inside its member's row, in monospace with the expiry and the instruction to give it to the person. **Copy code** copies the code; **Copy with instructions** copies the address of this PRKS, the login, the code, its expiry and the steps. Each code stays until **Hide code** or until Settings closes, also when another member gets a code, and it is never stored. Closing Settings with a code that was not copied asks first and names the members. **Sessions** opens the member's live sessions in this Library as rows with the same device text (never the member's own name for a device) and **Sign out**, and one Current password field (the owner's) with **Sign out all sessions of** the member, like the Account sessions list. That password clears when Settings closes. **Add a member** below the list has Login, Display name and Role and one primary **Add member** button; the new account's code then shows in its row. A refusal (last owner, login taken, shared account) shows the server's reason as an inline error. Opening Settings does not fetch it: each activation reads `GET /api/members`, and every change reads it again. The sign-in dialog stands on an opaque `--surface-muted` page, because the reads of the page behind it fail while nobody is signed in; the address in the browser stays and opens after sign-in. The dialog opens only when a page starts signed out: a session that ends while a page is open leaves that page and its unsaved text as they are. The dialog has a ghost **Set up with a code** button that swaps the form for Code, New password, New password again, **Set up** and **Back to sign in**. Back clears the password fields and keeps the code. When the account has no passkey yet, **Set up** also asks the browser to create one; success then shows the ten recovery codes once, as a monospace list with **Copy**, **Download**, **Print** and **I saved them**, and returns to the sign-in form with a status line. Under the password, a native checkbox **Trusted device** (off by default) has help text: it keeps the account's offline copy after sign-out and opens it without a connection, and it stays off on a shared or public computer. The choice is recorded for the account that signs in, whatever step finishes the sign-in, as soon as the sign-in succeeds: also before security notices are dismissed. After the right password, the dialog asks for the passkey (**Use passkey**, with ghost **Use a recovery code**, which shows one Recovery code field, and **Back to sign in**). A cancelled passkey or a browser error keeps the step open with an inline error, because nothing reached the server. A server refusal (wrong passkey or recovery code, expired sign-in) ends the waiting sign-in, so the dialog returns to the password form with the reason. When the account has security notices from before this sign-in, the dialog shows them after the second step, before the Library opens: a "Recent security notices" heading (focused), one line per notice, the same hint as Settings, and a primary **Continue**, which dismisses them and opens the Library. When the setup page closed before the owner's passkey was made, the dialog opens on the code form, filled in, with text for the owner: the fields are **Your password** and **Your password again**, the hint says why the password is asked for, and the button is **Create passkey**.

**First-run setup** (`frontend/setup.html`, `frontend-app/src/features/setup/`) is one flat panel with five steps: Setup token, Owner and Library, Review, Passkey, Recovery codes. Under “Step 1 of 5” an ordered list names all steps from the start; the current one is semibold in `--text-primary` with `aria-current="step"`. Each step has one primary button, and focus moves to its heading. **Create Library** on Review writes everything. The Passkey step does not ask for the password again. A cancelled passkey or a refusal shows an inline error and keeps the step open. Recovery codes use the same list and save buttons as Settings, and **I saved them** opens the sign-in page.

In Signed-in sessions, Passkeys, Recovery codes and Members, Escape closes an open inline confirmation, rename, chosen session or role choice and returns focus to its opener. The next Escape closes Settings. While that panel is saving, Escape does nothing.

**Settings switches** in General, Reading & layout and Export use one native button with `role="switch"` per setting. The entire row is clickable and at least 44 px high. Use the visible label as the accessible name, keep any explanation as a separate description, and align the switch track at the end. Keyboard search focuses the switch without toggling it. Help and reading options have a leading icon and a visible label.

**Reading & layout** groups the three device-local layout toggles (Force mobile layout, Research notes beside PDF when narrow, Remember PDF page and zoom per file) with a panel-level "Stored on this device" note. The narrow-notes toggle applies only to narrow **stacked** containers (and Force mobile layout); tiled panes always keep Notes as a drawer. The control itself is never disabled.

**Export** keeps .csl import beside expandable CSL help. Reload styles retries only a failed list read, independently of any unconfirmed import. Reset sits beside the BibTeX/BibLaTeX field count. Two fields fit per row on phones and three from 800 px. Below 300 px the fields stack. Labels wrap inside their own buttons. A failed read offers Retry in place and hides the unconfirmed switches. Save feedback sits above the fields. A compact "N of M fields included" summary sits above the toggle grid and is derived from the existing toggle `aria-checked` state — it is not a second source of truth. A **Metadata lookup** section below it names the service each Look up button asks (Crossref for a DOI, Open Library for an ISBN) and says the request goes from the server, once per click.

**Backup** separates "Create backup" from "Restore backup" with headings and a rule. A hint above **Download backup** names when and by whom the last backup was made, or "No backup yet." The file is named after the Library and the local date and time. The separate "Replace library?" dialog shows the library now (counts and last change) and the backup (counts and date) one under the other, and a warning always says that everything changed after the backup is lost, and names the records it has fewer. **Download a backup of the library as it is now** stands under them, with the same progress as in the panel. RESTORE can be typed only after both are shown; a library that cannot be read gives an inline error with **Try again**. After the restore the page reloads and an alert dialog, "Library restored", names the date and the contents of the backup until the person closes it. A failed restore says that the library was not changed; a restore with no answer says that the outcome is not known. Choose file and Verify share a row. Verification requires a selection. The full filename wraps below the actions, and clearing the selection also clears the verified summary and returns focus to Choose file. **Look inside** opens "Bring back from this backup" for the verified file: a search field with focus, **Missing** and **Everything** with their counts, and a list of rows with the kind icon, the title, the kind and the date of the last change. Only a missing entry has a checkbox; **Everything** also names the state of each entry. A line under the list says how many entries of each kind come back and which entries they link to come with them. **Bring back** adds them all or none, never changes an entry of the library, and asks for no typed word. The result shows in the dialog, the list is read again, and open pages show the entries without a reload.

**Maintenance** groups PDF text index rebuild and PDF linearization behind a short "these tools are normally unnecessary" intro and ordinary secondary-button styling — no danger treatment, no additional maintenance tools beyond what already existed. Actions sit beside their descriptions and stack below them at narrow widths. Rebuild index reports whether background work was queued or was already pending. Placeholder counters are never presented as completed work. While the server cannot rewrite existing PDFs, linearization shows the reason instead of a button. A refusal because of the role says that an Editor or an owner can do this.

**Diagnostics** holds all performance instrumentation (summary, route table, spans, thumbnail metrics, client request coordinator, Refresh/Reset/Copy). Refresh, Copy report and Reset precede the measurements. The first five routes appear initially, with an option to show all. Copy always includes the full report. In narrow panels the route spans the full row above localized measurement labels with timing units in milliseconds. If the initial read fails, Refresh becomes Retry, Copy report stays disabled and Reset remains available. The server measurements are owner only: another member does not see this section. The performance block is the existing Vue surface rendered inside `#prks-settings-perf-root`. Opening Settings does not fetch it. The first activation of the Diagnostics category starts one query for `GET /api/diagnostics/performance` (retryable failures can cause additional requests); switching away and back reuses the TanStack Query snapshot without an automatic re-fetch; Refresh invalidates that query and fetches again. Reset clears the in-process window and then invalidates the same query. The offline-cache section in this category is a separate read, and so is the editor recovery drafts section after it (see Research Notes recovery). A small **About PRKS** legal-notice section follows diagnostics, with no additional category tab: it identifies PRKS-authored code and documentation as AGPL-3.0-only and notes that third-party components retain their own licenses. It includes the no-warranty notice and links to the upstream source, license text and third-party notices. Modified deployments must point users to their matching Corresponding Source; the default link identifies only the upstream project.

**Storage** is read-only (#720): where the Library's files are, under a `Whole installation` scope badge. Two rows under one heading, as storage-architecture §9.2 describes: **Library files** (the resolved path in monospace, the configured spelling when it differs, free space of total, and the source: `Set by the environment`, `Set on the command line`, `Set in the bootstrap file` or `Default location`) and **Library database** (`PostgreSQL · host:port/name`, "Managed by your deployment"). A **Files** list gives counts only, never names: files the Library names, missing from the folder, waiting for cleanup, unused files waiting for cleanup, kept by a restore. A **Folder** list, closed behind a **Details** disclosure, gives the storage ID, layout version, storage move state, filesystem type, local or network disk, case and Unicode name rules (measured, or `Not measured`) and directory sync. Missing files and a network filesystem each show a warning above the locations. File counts align at the end of each row even on phones. There is no Save, no path field and no "change folder" control: the folder is paired with the database, so a short note says a different folder means a new installation and a Library restore. "Open folder" and "Move library…" are not shown (desktop packaging #46, storage moves #721). Opening Settings does not fetch it: the first activation reads `GET /api/storage-status` (owner only, `no-store`), each reopening reads it again, and `Check again` re-reads it. A failed read shows an inline error with Try again.

**Deployment** is read-only: the deployment settings this PRKS was started with (environment, Compose `.env`, secret files), each with its key, its effective value, `Default` or `Set`, and a one-line summary, under a `Whole installation` scope badge. Secrets and host paths show only that they are set. It has no Save button and no editable control; a short note says these are changed on the host, need a restart, and can be checked first with `python prks_app.py config check`. Opening Settings does not fetch it: the first activation of the category reads `GET /api/deployment-settings` (owner only), and each later reopening reads it again, because the host may have restarted PRKS with new values. A failed read shows an inline error with Try again. All and Set buttons filter the loaded rows by source. Refresh checks the current values without leaving Settings. After a successful read, an **API reference** section links to `/api/docs` (new tab, owner only): Swagger UI over `/api/openapi.json`, served from `frontend/vendor/swagger-ui/` under the same CSP. Try it out sends only GET and HEAD.

**Storage-scope badges** (`Library-wide` / `This device`) sit next to Annotation author, BibTeX export fields, Appearance, Language, and Show help hints so persistence scope is scannable without a paragraph per row. `Library-wide` means stored server-side in the PRKS library, not cloud sync. Backup, Maintenance, and Diagnostics are actions, not persisted preferences, and carry no scope badge; Storage and Deployment carry `Whole installation`, because their values belong to the host, not the Library.

**Category selection is presentation state only**, not a setting: it lives in an in-memory module variable, defaults to General on page load, and may remember the last-viewed category for the remainder of that page session. It is never written to `localStorage`, `/api/settings`, or a URL hash — Settings stays a modal with no `#/settings/...` routes. Closing Settings restores focus to whatever launched it (icon button or command palette), never to the last category tab.

At narrow modal widths the vertical nav becomes a single-line horizontally scrollable strip, with each group heading before its categories, instead of squeezing panel content; the active category auto-scrolls into view and stays visually obvious.

### Application shell

The shell is one visual system, not three.

**Sidebar:** 250px desktop baseline, flat surface, 1px separator, compact navigation, Lucide icons. Selected, hover, disclosure, nested indentation, and section spacing are shared. All rows have one height, one left edge for icons and labels, and one column for chevrons.

**Navigation surface:** the sidebar, its rail, the phone bar and the More drawer share one dark surface in both themes. `#sidebar` and `.prks-quick-nav` give the shared text, border, state and focus tokens their `--nav-*` values, so a component inside them needs no colours of its own. The current destination has the selected surface and a semibold label, not accent-colored text alone and not a persistent purple edge.

**Groups:** every destination is in one of three named groups. **Now** holds Recent, Progress and Files for Processing. **Research** holds Projects, Concepts, Positions, Arguments & Stances and Graph. **Library** holds Folders, People, Playlists, Tags, Publishers, File Types and Saved Views. Only the People roles and the Progress states are behind a disclosure. All rows fit a 1440 × 900 window while both are closed. The rail shows some of the destinations in the same order and with the same names. Its names do not break inside a word. The number of waiting files is in the name of Files for Processing for screen readers, as “Files for Processing, 2 waiting”. The rail and the icons beside a split show it at the corner of the symbol, in the text colour of the navigation. Zero shows no badge. Search or jump lists all of them in these groups before the user types.

**Current destination:** a Work has no entry of its own. The navigation marks the page that its contextual Back leads to: Recent, File Types, a Progress state, Folders. It marks nothing for a Work opened from Search, from another Work, or from an address.

**Folder location band:** where the folder tree has no room, a folder page starts with its **Location**. The path shows the parent and the current folder in full, on more lines when needed. Longer paths shorten the names above the parent, with an ellipsis and the full name as tooltip. **At this level** lists at most three sibling folders as the rows of the folder tree, and one button opens **Browse hierarchy** for the others. The subfolders are listed by the page itself, not a second time in the band.

**Sidebar disclosure (People/Progress):** tri-state per family — `unset` (no explicit choice), `expanded`, or `collapsed` — stored under `prks.nav.<family>Expanded` (`"1"`/`"0"`; missing key is `unset`). An explicit user choice always wins over the active route. Only while `unset` may entering a route inside that family (e.g. `#/people/role/Reviewer`) auto-expand it. Pressing the disclosure toggle always visibly flips the family — there is no "forced open" case that silently reopens it. A family whose active route it contains, but which is collapsed, still gets a restrained `nav-disclosure--contains-current` indicator (accent label/icon) distinct from the `.active`/`aria-current="page"` treatment reserved for the actual destination link. People keeps a real `#/people` link plus a separate small chevron toggle, since it has a real landing page; Progress has no landing page, so its whole row is one native `<button>` (icon + label + chevron) — not a link, and not a `<span>` wearing a click handler.

**Account menu:** a ghost icon button (Lucide `user`, accessible name "Account") before Settings in the sidebar header, shown only for a password sign-in (`prksBrowserScope.authMode() === 'session'`). The menu names the signed-in user and has **Account settings** and **Sign out**, so signing out takes two clicks and is never beside Settings. An item runs after focus is back on the button.

**Sign out:** First it reads the device choice again (`prksBrowserScope.trustedDevice()`). On a shared device, or while the choice is not known, it signs nothing out and opens Settings on Account, which starts **Sign out of this browser** with the removal of the account's data (see Settings, Account). On a trusted device every open tab may refuse first, as on any leave (`prksWorkspaceLeaveAll`): a dirty editor asks, and choosing to stay leaves the session and every tab untouched. Then it ends the session through `prksBrowserScope.signOut()` and reloads to the sign-in page. Settings > Account **Sign out of this browser** on a trusted device takes the same path. A failure keeps the button and announces the error.

**Top ribbon:** Canonical global command bar. Controls use the same button primitives as elsewhere; “ribbon button” is not a separate semantic button system. Global search (`.prks-palette-launch`) remains visually prominent but restrained. Keyboard hint chips stay square (not pill).

**Reader:** A member with the Reader role sees no control that changes the Library. `browser-scope.js` puts `data-prks-read-only` on `<html>` before the first paint, and one rule in `style.css` hides the editing controls. A new editing control MUST be hidden there: put `data-prks-edit` on it, or give it a `data-prks-role` that ends in `-mutation-control`, `-edit-control` or `-create-control`. A message that asks for a change names only the state for a Reader (“No tags yet.”). A Work opens with its notes in preview, its reminders read-only (hidden when empty), and its PDF without annotation tools; filters, search, selection, citation and layout controls stay. The top ribbon says **Reader** “You can read, search and cite.” in secondary text; below 1100px only the word stays visible. Changes that the role stopped wait behind “N changes on hold” beside it. A form that is open when the role changes closes; one with typed text stays, without its Save button, and a dialog says that the text cannot be saved. A new Save button of such a form MUST be in the same rule; in a dialog, `ModalDialog` with `edits` does this and also holds Enter. The dialog offers Copy text and Discard, and with an editing role it asks once before it sends.

**Right panel:** Contextual auxiliary role. PDF annotations live in the PDF viewer's Annotations drawer, not in the right panel. Cards, fields, and actions inside it use the same primitives as the main page, at denser sizing where needed. Do not create a separate right-panel design system.

### Back

The browser's Back (the Back button or gesture of a phone) closes the topmost layer first and leaves the page as it is. A layer is a dialog, an open menu, the open list of a field, a hint, the workspace menu, the folder picker, an annotation popup, or a menu of the PDF viewer (toolbar menus, the menus beside a selection). In a small window the navigation drawer, the Details panel, the annotation sheet, the outline and the notes drawer are layers too, because they cover the page. Back does what Escape does for that layer: a form with text asks first, and a list inside a dialog closes before the dialog. With no layer open, Back goes to the page before. The sign-in is a layer only where it has "Not now": else there is no page behind it to return to.

---

## Theme model

Retain `system`, `light`, and `dark`.

A change of the theme, in Settings or by the system, applies in place and never reloads the page. A component that keeps colours outside CSS, such as the graph canvas, MUST draw again when `data-theme` or `prefers-color-scheme` changes.

Primitives derive from semantic tokens. Encode light/dark differences on the tokens once. Do not duplicate large blocks of `:root[data-theme="dark"]` and `prefers-color-scheme: dark` for the same component when a token can carry the difference. The root `color-scheme` follows the PRKS theme, not the OS, so native controls, scrollbars and pickers match it. Native checkboxes and radios use `--accent` and the shared focus ring.

Do not rewrite functional third-party overrides merely for aesthetic purity.

---

## Responsive strategy

Design for desktop application, medium/narrow application window, mobile/narrow PWA, and future tiled containers.

**Viewport media queries** are for genuine application-shell transitions:

- sidebar drawer
- right-panel overlay
- global mobile chrome

**Container queries** are for feature/page layout decisions:

- Work page internals
- cards / list density
- toolbars
- future tiled tab contents
- detail layouts

**Low windows** (at most 500px high, 480px to 900px wide: a phone in landscape): most of the height goes to the page. The tab strip and the top ribbon share one row, without the brand. The contextual back arrow stands in the PDF toolbar. Together they take at most 100px above a PDF. The last item of the rail, **More**, stays at the bottom while the other items scroll under it. No action is removed.

Every component should specify one of: fluid, compact, stacked, or overflow-scroll where semantically required. Do not hardcode `viewport >= X` into page components.

Minimum-width philosophy: components adapt instead of shrinking their desktop internals until they break. Touch/coarse-pointer hit areas must remain usable on mobile without making desktop oversized.

---

## Accessibility contract

### Keyboard

Every clickable non-native interaction must be keyboard-operable.

**Shortcut letters** follow the letter that the layout prints on the key. A layout of another script (Cyrillic, Greek) has no such letter, so there the place of the key on a US keyboard decides. Every shortcut with a letter asks `prksShortcutLetter` (`frontend/js/shortcut-letter.js`) and never compares `event.key`. Signs such as `/` and `?` go by the sign that is typed.

`/` focuses the filter of the page in the focused pane, and `?` opens **Keyboard shortcuts**, which the command palette also opens. The filter is the first visible `input[type="search"]`, or an input marked `data-prks-page-filter`. A page without one leaves the key alone. Neither key acts while a dialog is open, or while focus is in a field, the Notes editor or the PDF viewer. The dialog has a switch that turns both off in this browser, as WCAG 2.1.4 requires of single-character shortcuts. List each new application shortcut in that dialog.

### Focus

Always visible with keyboard navigation. The focus-visible contract above is mandatory for interactive primitives. A closed drawer is hidden, so its controls are not Tab stops.

After a page opens, the focus moves to its title. After going back, it moves to the link that had been opened, if the page still shows it. The focus stays in the pane that opened the page. A page that only changed its search or filter gives the focus back to the control that did it. The focus does not move when the user or the page has moved it in the meantime, for example to a linked question.

### Headings

The title of a page is its only level 1 heading, and each pane of a split has its own. Sections use level 2 and their parts level 3, without a gap. A PDF Work shows its title in the reader, so its level 1 heading is visually hidden.

### Trees

The folder tree and the group tree follow the [navigation tree](https://www.w3.org/WAI/ARIA/apg/patterns/treeview/examples/treeview-navigation/) pattern through `useTreeKeys`. A tree is one Tab stop. Up, Down, Home, End and letters move between the shown rows. Right opens a row or goes to its first child. Left closes a row or goes to its parent. Enter opens the page. The arrow beside a row is for the pointer only.

### Forced colours

Forced colours remove the fills of the selected state. One rule in `style.css` fills `aria-current`, `aria-selected`, `aria-checked` and `aria-pressed` items with the system colours `Highlight` and `HighlightText`, and the focus stays an outline. Mark each selected item with one of these attributes, not only with a class.

### Touch target

Dense desktop visual controls may be compact. Mobile / coarse-pointer hit areas must remain usable.

### Color

Never the sole carrier of state.

### Reduced motion

Respect the setting **Animations** and, with its value System, `prefers-reduced-motion: reduce`. No functionality depends on animation finishing.

### Text zoom

Layouts must tolerate browser zoom without important controls disappearing.

### ARIA

Use native HTML semantics first. Future workspace splitters use `role="separator"`, `aria-orientation`, `aria-valuenow` where applicable, and keyboard arrows.

---

## Interaction feedback contract

Established by the Usability Polish 10 pass. Governs how async mutations, destructive actions, and copy actions communicate with the user.

- **Async mutations expose busy state and prevent duplicate submission.** A button whose click starts an awaited request disables itself, sets `aria-busy="true"`, and shows an active verb (`Saving…`, `Adding…`, `Linking…`) before the request starts — not after. `prksSetButtonBusy(button, busy, { busyLabel })` in `frontend/js/ui.js` is the shared helper: it snapshots the idle contents on the first `busy(true)` call and restores them exactly (icon markup included) on `busy(false)`, so it is safe to call from a `finally` block unconditionally. Not every button needs this — navigation, disclosure toggles, local-only filters, and local copy actions do not have meaningful request latency and stay untouched.
- **Failed mutations always restore the control.** Every converted action restores busy state in a `finally` (or an equivalent guaranteed path), so a rejected request never leaves a control stuck disabled. The user can always retry without a route reload.
- **A Settings read control that disappears keeps keyboard focus nearby.** When Retry, Try again or a Refresh that a failed read removes had focus, focus moves to the first control at or after the place the Retry had, such as the list it loaded. It never moves back to an earlier control such as Sign out. With no control after it, focus goes to the panel itself. A Retry that stays after another failure gets focus back once it is no longer busy. Focus the user moved elsewhere stays there.
- **Errors stay near the action when there's a local surface for them.** Prefer an inline field/status message over a modal alert for recoverable async failures. Reserve `prksAlertDialog`/`prksConfirmDestructive` (`frontend/js/ui.js`) for cases with no local surface, duplicate-entry conflicts, or explanatory content that needs acknowledgement.
- **Successful saves do not require acknowledgement.** A normal save updates the UI (and usually closes the editor) rather than leaving a permanent "Saved!" banner or popping a confirmation dialog. A temporary inline "Saved" status is fine when the surface doesn't otherwise visibly change. Autosave (Research Notes, private/reminder notes) stays deliberately quiet — no new animation, no visual promotion beyond its existing tertiary status line.
- **Destructive confirmations name the destructive action.** The confirm button reads `Delete Person`, `Delete annotation`, `Remove from group`, `Unlink person`, etc. — never a bare `Confirm`/`Yes`/`OK` when a concrete verb is available. `Delete` destroys the entity itself; `Remove` ends a membership/relationship; `Unlink` ends a relationship between two records. `Cancel` stays `Cancel`.
- **Native dialogs are avoided except for one documented, intentional exception.** `window.confirm` is reserved for the synchronous pending-annotation-sync leave probe in `frontend/js/pdf-work-runtime.js` (`pdf-sync` on `prksTabLeave`). See `AGENTS.md` for why this one stays synchronous. Person profile and Work metadata dirty-route guards use the styled `prksConfirmUnsavedRouteLeave` Promise, with `Keep editing` as the safe action; the leave preflight awaits it before mutation. The Person profile and Playlist panel **Done** ask the same confirmation before they close a dirty draft. An approved preflight is not asked again when the route renders. Every other confirmation — including both PDF annotation-delete entry points — goes through the styled confirmation system.
- **Copy feedback reflects the actual Clipboard promise.** Show “Copied” only when the clipboard write succeeds. On failure, show “Copy failed”. Restore the idle label or icon after a short interval. Classic icon buttons use `prksFlashInlineCopyButton`. Vue buttons render translated feedback from component state so language changes update the live label.
- **The status control** (`WorkStatusControl.vue`) changes a status where it is shown, without a form. A click opens the badge from right to left into the five status symbols; its right edge stays, it covers the word “Status”, and nothing else moves. A choice slides the mark to the new symbol, closes the row to the right and saves at once. It is saved also when the user leaves the file at the same moment. Opening and closing take about 250 ms and stop with the reduced-motion rule. The name of a symbol shows above it for the pointer and the keyboard focus. Left and Right, Home and End move without saving; Enter or Space chooses. Escape, a click outside, Back, or the present status close it without a change, and the focus returns to the badge. A symbol is 34 by 28 px, 44 px on a touch or narrow screen. The button is named “Status: In Progress”; the choices are a named group of buttons with `aria-pressed`. In an open file, the palette offers the same choices as “Set status: …” once something is typed.
- **One message after a change that can be undone.** A change of a status, folder, tag, playlist or its order, person link or group member says what changed and for how many files, and offers **Undo** (`window.prksShowChange`, `ChangeMessage.vue`). There is one message at a time: the next change replaces it. It is at the bottom left of the page area, above the bar for selected files, and never moves the page or takes the focus. It stays for 8 seconds, and as long as the pointer or the focus is on it. A polite live region reads it once. Ctrl/Cmd+Z presses Undo when no text field, notes editor, PDF or dialog has the focus, also after the message is gone. Escape closes it and gives the focus back. While Undo works, the button says so. If Undo cannot finish, the reason is below, and Undo stays. Undo is a new change through the normal sync, also offline, and gives every file its own earlier value. A file that has a newer change stays as it is, and the message says how many. Changes that cannot be undone keep their question.
- **No other notifications.** Do not use this message for plain saves, or for errors and progress of anything but its own Undo. One exception: a control that saves at once and has no line for an error (the status control, a palette command) says here, without Undo, that nothing was saved. A notification center, other toasts and progress overlays are out of scope: inline status regions, inline field errors, temporary button feedback, and the existing confirm/alert modal cover these needs.
- **Focus-visible and reduced motion are application-wide, not per-feature.** New interaction states must render through `:focus-visible` (never suppress focus without a replacement) and must not add motion outside what `prefers-reduced-motion: reduce` already accounts for.

---

## Inline-style policy

Static layout/style attributes in `frontend/index.html` and first-party `frontend/js/` are forbidden.

Bad:

```html
<div style="display:flex; gap:8px; margin-top:10px;">
```

Replace with a meaningful component or layout class.

Allowed inline style is limited to **data-driven CSS custom properties**, for example:

```html
style="--depth:3"
style="--tag-accent:#…"
style="--tag-scale:…"
style="--doc-type-color:#…"
style="--prks-icon-size:22px"
```

where the value genuinely comes from application data. Prefer `--semantic-custom-prop:value` over injecting complete CSS declarations.

Dynamic document / tag / user colors are legitimate data, not design-system violations.

Icon pixel sizes passed into `prksIcon({ size: number })` must set `--prks-icon-size`, not `width`/`height` style attributes.

---

## Hardcoded color policy

General UI colors belong in tokens.

After migration, hardcoded colors outside token definitions should be limited to:

- document-type definitions
- tag defaults / domain colors
- graph semantic palette
- brand artwork
- third-party integration requirements

Classify before deleting a hex:

| Kind | Destination |
| --- | --- |
| UI semantic color | token |
| domain / data color | domain constant |
| brand artwork | asset |
| third-party workaround | documented exception |

Do not implement a naïve “no `#` in frontend” test.

---

## CSS organization

One runtime file: `frontend/css/style.css`.

Do not add Sass, PostCSS, Tailwind, Webpack, Vite, or extra CSS HTTP requests. The upcoming PWA/tunnel work benefits from a compact runtime dependency graph.

Sections, in order:

1. Tokens
2. Reset / base
3. Accessibility
4. Layout primitives
5. Buttons / controls
6. Forms
7. Tabs / navigation
8. Cards / lists
9. Status / messages
10. Dialogs / overlays
11. Application shell
12. Feature layouts
13. Third-party integrations
14. Responsive / container rules
15. Reduced motion

Feature-specific selectors are still allowed when the feature genuinely has unique layout.

Migration of existing families:

```text
introduce canonical primitive
→ alias legacy
→ migrate callers
→ prove no caller
→ remove legacy selector
```

Do not delete a legacy rule first and then repair every broken page.

B4/B5 CSS ownership (Vue class application for primitives lives in `frontend-app/src/components/`; rules stay here).

**B5 deletion follows proven selector consumers, never section number alone.** Physical `/* 0N */` placement is migration-era and is not a purge boundary. A selector that is unlisted in an older draft of this table is not safe to delete; this table is exhaustive for sections 01–15. Not every family in a section has a Vue primitive: §05 is not “all controls are now B4 Vue-owned.”

| Section | Semantic / shared families | Ownership | Physical placement now (not a delete boundary) |
| --- | --- | --- | --- |
| 01–04 | tokens, reset, a11y, layout primitives | Keep. App-wide | Canonical sections |
| 05 | `.prks-btn`, `.prks-icon-btn` | B4 Vue primitives (`PrksButton`, `PrksLinkButton`, `PrksIconButton`) plus remaining classic callers. Other controls in this numbered section are not automatically Vue primitives. There is no generic `.prks-disclosure` family. Research Graph uses `PrksDisclosureButton` on the button contract; classic graph JS still owns live expanded state. | Canonical button rules in §05. `.prks-btn--quiet-danger` is physically in §12. `.prks-tab:focus-visible` is grouped with §05 focus-visible rules; the tab family itself is §07. |
| 06 | `.prks-field` + form-pane | B4 Vue primitive (`PrksField`) for ordinary labeled native controls, plus remaining classic form-pane callers. Combobox, EasyMDE, and search-advanced stay specialized. | Canonical field rules in §06. Segmented is **not** a §06 Vue primitive; see specialized families. |
| 07 | `.prks-tab`, `.prks-tabs` | Shared/retained. Used by current Vue routes (Arguments, Folder Library) **and** classic callers. Not dead. Not classic-only. No B4 Vue tab primitive. | Canonical tab rules in §07 |
| 08 | `.prks-list-row` | B4 shared list-row contract. Work cards stay B5 feature CSS. | `.prks-list-row` in §08. `.prks-research-row` is a shared primitive but physically in §12. `.prks-scope-line` / `.prks-rel-summary` are physically in §08; semantically they belong with status/summary. |
| 09 | `.prks-state`, `.prks-inline-message` | B4 Vue primitives (`PrksState`, `PrksInlineMessage`) plus remaining classic callers. Classic Work-card summaries stay. | `.prks-state` in §09. Base `.prks-inline-message` (and `--empty` / duplicate `--error`) are physically in §12; a `--error` color rule also sits in §09. |
| 10 | `.prks-dialog` | Canonical shared structural contract (header/body/actions). Not a B4 Vue dialog primitive. Remaining classic caller: research picker in `frontend/js/components/works.js`, kept with the Research Notes product owner by the B5 audit; do not delete the family while it has consumers. | Canonical rules in §10 |
| 11 | application shell, sidebar `.nav-disclosure` | B5 shell/feature. `.nav-disclosure` is sidebar navigation, not `PrksDisclosureButton`. | Canonical section |
| 12 | feature layouts (work cards, PDF, ribbon, folder tree, processing, graph canvas) | B5 feature CSS **except** any shared/specialized selector that currently lives here. Deleting “all of §12” is forbidden. | Shared/specialized selectors physically here include `.prks-research-row`, base `.prks-inline-message`, `.prks-segmented*`, `.prks-btn--quiet-danger` |
| 13 | third-party integrations | B5. Keep while those integrations exist. | Canonical section |
| 14 | responsive / container rules | Cross-cutting. Ownership follows the selectors/features they modify. A media query wrapping a shared primitive is still that primitive’s CSS. | Canonical section |
| 15 | reduced motion | Permanent global accessibility behavior. Not B5 cleanup. | Canonical section |

Specialized canonical control family (used by Vue and classic; **not** a B4 Vue primitive):

- `.prks-segmented` — physically in §12. Keep the existing family (normal / status / icon). B5 may later wrap or migrate callers; do not treat it as a B4 primitive family and do not purge it as “§12 feature CSS.”

B4 does not split `style.css` into multiple HTTP files. Dead-rule deletion waits until B5 can prove no classic (or Vue) caller of that **selector**.

---

## Research entities

Concept, Position, Argument/Stance, and People indexes use dense `.prks-list-row` / `.prks-research-row` grammar:

```text
icon + title (+ kind)
secondary descriptive line / relationship metadata
```

Metadata is split into compact items, not one punctuation-heavy sentence. Indexes stay one list request. Do not fetch per-row extras.

Research insertion pickers use canonical dialog / field / list / action primitives (`.prks-dialog`, `.prks-input`, `.prks-list-row`, `.prks-btn`). `.prks-research-picker` is overlay/sizing/behavior only, not a second visual system.

Argument/Stance detail is read-first. Relationships are named rows, not raw ids. Edit uses the same research picker as note insertion.

Concepts, Positions, and Arguments/Stances share one scanning/search language, not three independent implementations. Each index route filters its own already-loaded array locally through `useResearchIndexList` plus a feature `match.ts` (same name/alias/parent or kind semantics). Typing never issues a network request, and the Argument kind filter (`?kind=`) stays the canonical route/query state that search narrows within, never a client-only replacement for it. Search state itself is runtime-only — never written to the URL, `localStorage`, `/api/settings`, or workspace persistence. An index distinguishes a genuinely empty dataset (creation action front and center) from a nonempty dataset with no query match (a "no matches" message plus a clear-search action) — the two states never share the same copy or actions.

**Arguments & Stances** in the Work panel lists what has the Work as a source: the name, the kind, each verdict with its target, and the cited pages. The card stays when the list is empty and says so. It follows changes of this device, sent or not, without a reload.

**Mentioned in notes** lists the Research Notes of other files that link to a file (Work panel) or a person (their page): the title of the note's file, then the text around each link with the link marked. The section is absent when nothing links to the record. It shows five notes, the one changed last first, then **Show all 12**. A click opens the file with its note at that link, marked until the next change of the text. The question before deleting a file or a person says how many notes link to it.

**In Research Projects** groups a record’s references by project in the Work panel and on Person, Concept, Position and Argument pages. The section count is the number of projects. A project heading opens its overview. Each link below opens its exact evidence or linked record (`?link=`), with the question and evidence role where applicable. A linked question in another project uses `?question=`. Focus and the outline identify the destination on arrival. A missing destination leaves the project available with a short notice.

Research detail pages (Concept, Position, Argument) share one section hierarchy: `.research-entity` containing `.research-entity__section` blocks, each opening with a `research-entity__section-head` (title, optional count, optional section-local action button) from `PrksResearchSectionHead`. A section's edit action lives in that section's own head, never floating in a trailing paragraph below unrelated content. Relationships (Concept parents/subconcepts, Position's targeting Arguments/Stances, Argument targets/sources/responses/mentions) render as real anchors via `PrksResearchRow`, never clickable `<div>`s or bare `<li><a>` lists — this preserves keyboard activation, context menu, Ctrl/Cmd-click, and workspace tile interception for free. Argument detail is the reference structure other research entities are brought toward, not a page redesigned to match them. A record is renamed, described and deleted on its own page: Rename and Delete are in the page header, and an edit that another tab or device overtook opens again with the draft and the newer text.

When the same Research Project field changes in an open draft and elsewhere, keep the draft editable. Show the saved value beside its own Keep on save controls in the overview, questions and link editors. Let readers expand long notes in place. My draft is the default. Keeping every changed field as Saved closes the form without queuing an edit. Choosing Saved leaves the draft available for review and recovery until Save. Editing the field again selects My draft.

Research Projects (`#/projects`, #315) are the first sidebar item of the Research group: a Project gathers the records below it. The index uses `PrksResearchRow` with the same local search. When the list holds Projects in two or more states, a state choice group (All first) narrows it together with the search; a state that leaves the list resets the choice to All. The detail page uses the `.research-entity` section hierarchy: Overview (purpose, scope, description; Edit in the section head), Questions, Open problems and Linked records. Questions and subquestions are one nested list with Edit, Add subquestion and quiet-danger Delete on each row; a subquestion indents under a left rule. A reorder button beside the section count switches that section to Move up/down arrows on rows with siblings. After a move, focus stays on the moved row's arrows. An open problem reads "Your claim" because it is the researcher's own statement about a gap. Its evidence groups by role (Supporting, Contrary, Answers, Related). Each evidence row links to the canonical record and shows the researcher's note under it, so interpretation never reads as a property of the record. Edits are inline forms with `PrksField` and `PrksEditStatus`; a stale revision shows the conflict status and the page reloads the Project. Links and evidence are added through the shared research picker. Record pages (Concept, Position, Argument, Person, and the Work panel) show an "In Research Projects" section only when a Project references the record. Projects need a connection; offline, the route shows the shared connection-required state and record pages leave the section out.

**Find in project** searches the loaded overview, questions, open problems, evidence and linked records in reading order. Results show the parent question and a matching excerpt where relevant. Selecting one replaces the list with previous, next, return and close controls at the record. Search leaves inline editors mounted and uses saved text. Jumping to a record hidden by the Linked records filter clears that filter. On narrow screens, the project title and summary span the width below the actions.

In a header 36rem wide or narrower (`.prks-record-header`: Project, Concept, Position, Argument), the record name takes the full width and the actions move to the row below it. In a Project the question is the strongest text of its block (`--text-lg`, semibold) and the titles of its linked records are lighter (`--text-md`, medium). A question count includes subquestions at every level.

**Delete on a detail page** follows one rule for every record. It is a quiet `.prks-btn--quiet-danger` button (transparent until hover or focus, then red), never as prominent as the actions used every day, and it is always the last action of its place:

- In the page header, after the frequent actions and with a small leading margin (`.prks-page-action--destructive`): Folder, Playlist, Saved View, Concept, Position, Argument and Project.
- In the disclosure in Details that also holds Merge, after Merge: File and Person. A disclosure or menu is never made for Delete alone.
- At the end of the edit form: Person Group.

It always asks for confirmation. A delete that PRKS knows the server refuses, such as a Folder that holds files or a Concept that a research note mentions, says so and does not ask.

Concept parents are picked by name or alias in the shared research picker, which leaves out the Concept itself, its descendants and the parents it has. Each pick and each remove button saves at once.

Graph inspector selection uses one `doc-meta-card` (identity, action, neighbor lists). Do not wrap each neighbor group in another bordered card.

Profile pages separate summary metadata (lifespan, aliases, groups) from long-form biography and from external references.

## Research visualization

The Research Graph canvas is the primary surface: when nothing is being configured or inspected, almost all available space belongs to it. The permanently visible toolbar is compact (Find, Fit, Hierarchy, Reset layout, Filters, Legend); filter checkboxes and the legend are disclosed on demand from that toolbar, not rendered permanently underneath it. Chrome around the graph (header, find, filters, legend) uses page / toolbar / field / panel / filter-toggle primitives.

The lines on the map show what a relationship means, in color and in shape: Supports is a solid green line with an arrow, Opposes a solid red line with a bar, Qualifies a dashed amber line with a diamond, Holds a solid green line with a dot. Names keep one size on the screen (12px) at every zoom, on a background in the color of the map, and take up to three or four lines. A name stands below its record, or above it when there is no room below. A name that would cover another name or a record does not show; the selected record, its neighbours and the records with the most relationships take their place first. A long name is cut; the hovered and the selected record show the full name. A selected record also shows the label of each of its relationships. Two relationships between the same two records are two curves with labels on lines of their own. The Legend draws the same lines.

The map has two layouts: the network, and **Hierarchy**, which puts each record below what it belongs to (a Concept below its parent, an Argument below what it answers, a Work below what cites it). A layout depends only on the data: **Reset layout** gives the same arrangement each time. A record that a person drags stays there, in that layout, until **Reset layout**. The layout choice and the dragged places are kept on the device for each account (`frontend/js/research-graph-layout.js`). Records without a relationship stand together in a labelled block next to the map; a record that a person drags out of the block leaves it. **Fit**, and the first view, show the map as large as it can be together with one row of that block; the other rows show where the canvas has room.

Map and Connections share the view switch, Filters and Legend. People and Research Projects appear under Nodes in Filters. The filter button counts changes from the route's defaults: the People or Research Projects layer that a focus turns on is a default there. A focused route still opens the map. On a narrow pane, Connections shows the source, relation and destination vertically. Each record opens from its own row. Search matches words across both titles and the relationship, with exact matches first. Escape clears the query. Load more focuses the first added record.

Filters and Legend are mutually exclusive inline disclosure panels local to the Research Graph, not a floating popover: opening one closes the other, and each collapses to zero height when closed while its controls stay alive in the DOM. Graph filter state (which node/relation types are shown) belongs to the workspace tab. The tab keeps it while it is open, so going Back to the graph or opening it again shows the same types. A focused route always shows the kind of its record. **Reset filters** in the Filters panel appears when a filter differs from the route's defaults and returns to them. The state is never persisted to localStorage, workspace persistence, `/api/settings`, or the URL — except the People toggle, which still triggers a graph reload with `people=1/0` as before. The Research Projects toggle is such a runtime filter: it is off unless the route focuses a Project or a record that only a Project brings into the graph, and it is disabled when the Projects layer is not available.

The inspector exists only for an actual node or edge selection; it is TabContext-owned runtime state exposed by the focused Research Graph runtime (`hasSelection()`), never inferred from DOM markup. With no selection the global right panel is hidden and the canvas reclaims that width — there is no permanent empty "Selection" placeholder card. Selecting a node or edge reveals the panel; clearing the selection (canvas click, the inspector's explicit close control, or a filter hiding the current selection) hides it again. An unfocused Graph tile never controls the global right panel — only the focused Graph runtime's own selection does, and switching workspace focus away and back preserves that selection without remounting the graph or refetching data.

Status messages (a node hidden by filters, a failed reload, a graph-too-large notice) belong to a Graph-local status region near the toolbar, not the inspector — the inspector's contract is selection details only, so it can be safely hidden when there is no selection without losing status feedback.

A focused or found node is framed with its direct neighbours. The zoom never goes past 1, so a node without neighbours keeps its normal size.

Showing or hiding the inspector must not reset the graph's pan, zoom, or layout: it only triggers a Cytoscape container resize (`cy.resize()`) on the next frame, never `fit()` or a layout re-run.

Graph node colors are domain visualization (documented exception). Node types use the same Lucide icons as Research / People navigation (Concept `network`, Position `flag`, Argument/Stance `messages-square`, Work `file-text`, Person `user`) on a muted surface with a semantic border.

Full relation descriptions belong in the inspector. Canvas edge labels are exceptional: short, horizontal (`text-rotation: none`), and only for the hovered or selected edge. Selecting a node highlights incident edges and dims the rest; it does not mass-label those edges.

---

## Third-party integration boundaries

### EasyMDE

PRKS owns: outer border, surface, toolbar colors, focus relationship, theme overrides, spacing around the editor.

EasyMDE owns: editor mechanics.

### EmbedPDF

PRKS owns: viewer chrome, toolbar integration, pane border/surface, sync indicators, surrounding layout.

EmbedPDF owns: rendering, selection, annotation mechanics.

### Research Graph / Cytoscape

PRKS owns: page chrome, filters, legend, canvas frame, and the right-panel selection inspector.

Cytoscape owns: layout, hit-testing, and in-canvas node/edge drawing. Style/config for those live in `research-graph.js`, not a parallel CSS theme.

The selection inspector is plain right-panel content — it uses the same contextual-sidebar language as every other route's right panel (`right-panel-stack`, a small kicker label, a title, quiet metadata, a primary action, then relationship sections built from `person-sidebar__section-label` and `prks-list-row`/`prks-research-row` rows). It is not wrapped in a `doc-meta-card`; the right panel itself is already the container. The inspector's own "Clear selection" (a quiet ghost/text action) only clears the Graph's node/edge selection — it is distinct from the right panel's Close, which only hides the panel.

Do not modify their behavior during visual normalization. Do not try to make them disappear into generic HTML styling.

---

## Component gallery

`tests/browser/design_system.html` is not a mock. It loads production CSS and Lucide:

- `/frontend/css/style.css`
- `/frontend/vendor/inter/inter.css`
- `/frontend/vendor/lucide/lucide.min.js`

It uses the exact production classes. It must not define a second private design system.

The gallery’s own `<style>` block may own **fixture layout only** (max width, section arrangement, swatch specimen dimensions). Inline styles in this fixture that demonstrate token values or swatch colors are outside the production inline-style policy.

Themes: `?theme=light` and `?theme=dark` (deterministic).

Representative container widths for review: 1440, 900, 600, 390.

The gallery is the place to answer “how should a PRKS button / tab / field / status look?” without searching a random feature page.

Future workspace examples in the gallery are static visual specimens only.

---

## Visual acceptance

A migration is not complete merely because every page uses classes beginning with `prks-`.

- **Buttons:** An action with the same importance looks like the same type of button everywhere.
- **Typography:** Page titles, section titles, metadata, and help text are immediately distinguishable without arbitrary local font sizes.
- **Spacing:** Similar component relationships have the same spacing rhythm.
- **Surfaces:** A panel / card / input means the same thing visually across pages.
- **States:** Selected, hovered, disabled, focused, saving, and error states follow the same grammar.
- **Light / dark:** Hierarchy is equivalent in both themes.
- **Narrow layout:** Components adapt instead of simply shrinking their desktop internals.
- **Density:** A reasonable result generally fits at least as much useful research information on screen as the current UI.

---

## Documented exceptions

Each exception states the component, the rule being broken, why, and whether it is temporary or permanent.

| Component | Rule | Why | Duration |
| --- | --- | --- | --- |
| PDF canvas / EmbedPDF pane | Surface tokens; square chrome only around the viewer | The canvas background is owned by the PDF renderer; light-theme pane chrome `--pdf-pane-chrome-light` is a documented PDF-integration surface, not a generic page gray | Permanent |
| EasyMDE / CodeMirror internals | UI type scale, focus ring, square chrome | Editor mechanics and generated markup are third-party; PRKS styles the wrap, toolbar, and theme tokens only | Permanent |
| User-selected tag color | Generic accent palette | Tag color is user/domain data via `--tag-accent` | Permanent |
| Document-type colors | Generic accent palette | Type identity is domain data via `--doc-type-color` | Permanent |
| Research Graph node/edge palette | Generic accent palette; no decorative color | Graph categories are domain visualization inside Cytoscape, not UI chrome | Permanent |
| Progress status colors | Generic success/warning/danger | Reading-progress states are a fixed domain set (`--status-*`) | Permanent |
| Brand logo / PWA icons | Application accent is purple | Multi-color illustration is brand artwork, not interaction chrome | Permanent |
| Native checkbox / radio UA styling | Fully tokenized form controls | Native form widgets retain UA metrics; custom check glyphs in role pickers stay square | Permanent |
| Markdown preview typography | UI type scale | Rendered note content may use document-like sizes inside the preview | Permanent |
| Icon numeric `size` | Spacing/control tokens | Geometry, not spacing; expressed as `--prks-icon-size` | Permanent |
| Tag cloud / type-list sizes below `--text-2xs` | UI type scale | Density and `--tag-scale` calculations, not ordinary chrome type | Permanent |
| Top-ribbon `.ribbon-btn` padding `7px 9px` | Control padding tokens | Ribbon fitting at narrow widths; not a second button type scale | Permanent |
| Work `.page-header--work` padding `4px 6px` | Page-header padding | Workspace chrome tightness around the PDF/notes split | Permanent |
| Component gallery fixture | Production inline-style policy | Gallery `<style>` and token/swatch inline styles are test-fixture layout only | Permanent |
| Sign-in dialog (`#prks-sign-in`, `frontend/js/sign-in.js`) | Dialogs: Escape, backdrop and close through `requestModalClose`; a pristine modal closes; no per-modal key handler | It is what a signed-out browser sees, and nothing behind it can be used, so there is nothing to close back to. It has no close control and ignores Escape and the backdrop. It stops every `keydown` at the window in the capture phase, so the inert application's document-level shortcuts never run; typing, Tab and Enter keep their default action. A successful sign-in reloads the page. Over a page whose session ended (“Session end” below the state table), Escape and “Not now” close it and the page stays | Permanent |
| CI statistics page (`scripts/ci/ci_stats_site/`) | Summary without KPI tiles; no card per section; one theme system with system/light/dark choice; new components need a gallery entry | A standalone GitHub Pages report outside the application. It loads no PRKS CSS, so it keeps its own small token set and follows the system color scheme. Three summary tiles carry the headline numbers. Each chart is a bordered section. Pointer tooltips repeat values that the keyboard reaches through each chart's table | Permanent |
| Browser feature notices and connection pill in a main column under 720px (`.prks-feature-notice`, `.prks-connectivity-indicator__label`) | Icon + text when the state matters | With their labels, the notices push New File out of the top bar on a 320px phone. So each notice shows its icon only, and beside a notice the connection pill shows its icon only too; their text stays in the accessibility tree. The notices share one button: a tap, a click, Enter or Space opens a Reka `Popover` with the full sentence of each, and Escape closes it and returns focus. The top bar has no room for an inline disclosure panel, so this is the shell's one floating popover; it uses the overlay tokens and no shadow. Settings → Diagnostics shows the same sentences without a tap. A main column of 720px or more shows icon + text | Permanent |
| Future overlay shadow | `--shadow-*` is `none` | If a floating overlay later needs a shadow, document it here before shipping | Reserved |

---

## Maintenance

This document is updated in the same change that introduces a new primitive. The component gallery is updated in that same change. Production usage comes last.

Upcoming work that must not invent a parallel visual system:

- tiling / window-manager behavior refinements that must reuse existing chrome

Queued / syncing / conflict sync UI already ships with the durable outbox and
must keep using the operational-state contract above — do not invent a parallel
visual system.
