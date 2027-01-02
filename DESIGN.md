# PRKS design language

PRKS is a dense, calm, utilitarian research workspace. It should feel closer to a native research/database application than a consumer website. Information hierarchy comes from typography, spacing, borders, selection and restrained color—not decorative surfaces.

Core visual attributes: dense, structured, flat, square, quiet, precise, information-first, desktop-app-like, still usable on narrow/mobile PWA layouts.

This document is the authoritative visual and interaction contract for every future PRKS UI change.

---

## Purpose and authority

This file exists so UI work does not invent a second look, a second button family, or a second status language.

It governs:

- `frontend/css/style.css` (shared styles and tokens)
- `frontend/index.html`, first-party `frontend/js/` templates and `frontend-app/`
- `tests/browser/design_system.html` (the production-class visual reference)
- browser/PWA chrome that carries the application accent (`manifest.webmanifest`, `theme-color`)

It does not govern:

- EmbedPDF rendering, selection, or annotation mechanics
- CodeMirror internals of the notes editor beyond the PRKS-owned chrome around them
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

### Behaviour of single parts

The behaviour of these parts is in its own file. Each file counts as much as this one. Read it when you change that part.

| File | Part |
| --- | --- |
| [docs/ui/adding-files.md](docs/ui/adding-files.md) | New File, Files for Processing, new folders, citations and citation files |
| [docs/ui/tabs-and-split-view.md](docs/ui/tabs-and-split-view.md) | Workspace tabs, panes, dividers and drag and drop. Saving a workspace is in [Workspace persistence](#workspace-persistence) |
| [docs/ui/research-graph.md](docs/ui/research-graph.md) | The map and Connections of the Research Graph, its filters, legend and inspector |
| [docs/ui/pdf-reader.md](docs/ui/pdf-reader.md) | The Page numbering dialog. The other rules of the reader are in [Work / PDF composition](#work--pdf-composition-density) |

### Approving a new component

Any future feature that needs a genuinely new primitive must:

1. Confirm an existing primitive cannot express it.
2. Define the semantic need.
3. Update this document.
4. Add the primitive to `tests/browser/design_system.html`.
5. Then use it in production.

Do not create a new button, card, tab, status, or dialog style inside a feature file first. This is especially important for workspace tabs, tiling, splitters, and PWA offline/sync UI.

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

Components respond to their available container, especially inside the tiles of split view. A Work page inside a 600px tile must behave like a 600px container even if the monitor is 1920px wide.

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

**People list:** the list is sorted by last name, so each row starts with it: “**Baars**, Bernard J.” Other pages show “Bernard J. Baars”, and a screen reader says the name that way here too. A person with only one name stands under that name. A heading for each letter stays at the top while its rows scroll. The letters follow the order of the list: Č stands under C and Đ under D, numbers and signs come first, a sign of transliteration before the first letter (ʿAbduh) does not count, and each other script has one heading after Z. With more than 50 people, a row of letters above the list jumps to a heading and moves the focus there. Letters without people are gray, and a filter hides them. The row is one stop for Tab, and the arrow keys move in it. On a phone it scrolls sideways. With a filter, people found only by an alias, a role, a group or the biography come last, under “Found in other details”.

**People and tags of a file** are changed where Details shows them, without a mode for it, and the chips look the same before, during and after a change. The header of Linked Persons has **Link person**. The “…” at the end of a person’s chip opens a menu with the role on this file, **Name on this file…** and **Unlink person**. The header of Tags has **Add tag**, which opens and closes the search field under the chips, and the × of a chip takes the tag off. Unlinking a person, changing a role and removing a tag ask nothing, because the message after the change offers Undo; one Undo takes back a role change. The focus then goes to the same control of the next chip, or to the header button after the last one. Readers see the chips without these controls.

In People and Groups, names take priority over dates and counts. Wrap dates or names when needed. Group links keep their own touch targets. The Group tree shows member and subgroup counts with labeled icons. A search counts direct hits only, even when the tree shows relatives for context. Enter opens one unambiguous result. Escape clears the query and restores the previous expansion state.

Manage members focuses person search. Picking a person focuses Add for explicit confirmation. Removing a member requires confirmation and leaves the profile intact.

In Edit profile, choose an existing group by tapping a result or using the arrow keys and Enter. Hide groups already on the draft. Removing a group makes it available again. Add can create a new top-level group immediately. Save profile commits membership changes.

Edit group gives way to its form and focuses the name field; Save or Cancel brings the button and the focus back. When Edit cannot open, the reason stands under the group’s name. Clearing the parent makes the group top-level on Save. Keep the parent, name and description in the same draft.

Person profile editing survives global right-panel ownership changes while its Person TabContext remains live. Its draft and selected Groups belong only to that TabContext; another Person context can never read or mutate them.

Person profile and Work metadata drafts are runtime-only TabContext state, never workspace persistence. Focus changes between simultaneously mounted contexts preserve those drafts and do not prompt. Route replacement, unmount, parking, and destruction preflight dirty drafts through `prksTabLeave`; rejected leave preserves route, tab order, Main/Secondary topology, focus, draft state, and editor DOM as one atomic no-op. Batch lifecycle operations finish every affected preflight before changing workspace state. Focusing a visible pane does not. The Playlist edit form follows the same rules: its draft is dirty while it differs from what Edit opened on and no Save of it is in flight, and its own Cancel and Save end the session without asking. A pressed Save or Done outlives in-app leave until its write is queued; only the form's Cancel abandons it, and the browser leave warning holds until the write is queued. An open PDF annotation comment popup whose text differs from the saved comment follows the same rule: in-app leave asks, and its own Cancel and Save comment are not guarded. Research Project overview, question and link editors follow the same rule: a draft that differs from what its editor opened on, with no Save in flight, asks on in-app leave. When a merge or a delete in another place removes the Project, link or question of a dirty editor, the page keeps the draft and lists it under `Unsaved changes to removed items` with its text, `Copy text` and quiet-danger `Discard` (destructive confirm). The draft stays guarded until it is discarded. It never changes the link that a merge kept. A Passage title draft (Work panel) follows the same rule: a title that differs from what Edit opened on asks on in-app leave, also while another pane has the Work panel. When another place deletes its Passage, the Work panel keeps the title with `Copy text` and quiet-danger `Discard` (destructive confirm), and it stays guarded until it is discarded. A reload or tab close cannot be preflighted: while any of these drafts, a Processing card with unsaved edits, or a create dialog with changed fields is dirty, the page asks for the browser's own leave warning (`src/lifecycle/page-leave-guard.ts`), and nothing is kept across the reload.

**Width of Edit metadata.** Where Details is docked beside the page, the panel takes the width that the page can spare while the form is open, up to 720px. It grows only while the file keeps 480px, so the first page stays visible. The other modes of Details keep the normal width. When the form is 28rem wide or more, short fields stand in two columns: year, date and publisher; location and edition; journal with volume, issue and pages; ISBN and DOI. An archive document has no publisher, ISBN and publication details unless they are filled; it has the group `Where the original is` with Archive, Collection, Box and Folder in the box instead. Below that, and in every overlay, it has one column, and only year with date, volume with issue and box with folder share a row. The title field grows with its text. Each progress button shows its name.

Work Edit metadata has one `Save` button in its sticky footer, beside Close. It saves every section that holds an unsaved edit, each section as its own transaction. Ctrl/Cmd+S and Ctrl/Cmd+Enter anywhere in the editor press it. A section whose fields differ from what the session last saved reads `Unsaved changes`, never `All changes synced`. A video's source URL keeps its own `Save video source`, because it replaces which video the file is. An item of a source whose player also shows books, such as the Internet Archive, has an open Document type and all bibliographic fields, and its address keeps its own `Save source`. A video of document type Online asks for its channel and its date; with another type, such as Lecture or Archival, it has the bibliographic fields of that type, and a filled field always stays.

**Edit metadata conflicts** use one comparison in Identity, Progress, Video source and Bibliographic details. Keep the device value first and the server value second, each beside its own action. Stack them when the panel is too narrow for two columns. Label bounded previews and retain the original discard-only state when reapplying is unavailable. Details owns scrolling so the footer stays reachable. Its count button moves focus through unresolved fields in panel order without resolving them.

On group detail, each subgroup opens directly. The member count moves focus to the membership controls in the same pane without changing modes.

**Timeline of people and files** (`features/timeline/`). The members of a group and the linked records of a project have the choice **List** or **Timeline**. The timeline has one row for each person: a bar from birth to death, and a mark for each file at its year. A group shows all files of its members. A project shows all files of the linked people, and brings in the people of the linked files with only those files; files without a linked person have the last row. A role as Mentioned gives no mark.

- A bar without a date of death fades out after the last file and never after this year: PRKS does not say that somebody is alive. A date with “c.”, “around” or a question mark has a soft end, and a file with such a year has a dotted mark. A person without a date of birth has only the marks, and the line of the death, which is dotted for such a year.
- A mark is filled for a file in the library and empty for an entry without a file. Marks at almost the same year stand below each other. Shape says the difference, not only colour.
- The pointer on a mark shows a line down the year and a card with year, type, status, title and age. “About” stands before an age that comes from years only. A click opens the file. A finger opens the card first, and the card opens the file.
- Minus and plus change how many years fit; the drawing then scrolls to the side, and the names stay. Order: by birth, by first file, by name.
- The drawing is hidden from screen readers and has no tab stop. **Show as table** has the same facts.
- When PRKS cannot read the people and files again, the old timeline stays with a message and **Try again**. A message also says how many linked people and files the lists on this device do not have yet.
- **Not on the line** names each file and person whose date PRKS cannot read as a year.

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
| `--search-mark` | Words that a search found, in a result |
| `--danger` / `--danger-soft` | Destructive |
| `--success` / `--success-soft` | Success |
| `--warning` / `--warning-soft` | Warning |
| `--info` / `--info-soft` | Informational |

Matching border/text tokens exist only where theme contrast requires separate values.

Domain-specific colors are allowed for Progress states, document types, user-selected colors of tags, folders and Research Projects, and graph semantic categories. Those are data semantics, not general UI colors. Do not force them into the generic accent palette.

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

PRKS uses Vue 3 components from `frontend-app/src/components/`. Use a component when there is one. Older parts in `frontend/js/` use the same classes without Vue.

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

Preserve the specialized notes editor, combobox, and segmented controls; their outer visual treatment must conform.

`.prks-field__label` is `text-xs` / 600. Do not uppercase it.

Migrated Vue forms wrap ordinary labeled native `input` / `select` / `textarea` in `PrksField`. The native control binds slot props `labelledBy` and `describedBy`: the label id, then help and error ids composed in that order (not replaced). Comboboxes, segmented status, the notes editor, and search-advanced rows stay specialized and do not go through `PrksField`. Projects and the Argument editor use `PrksChoiceGroup` for short single-choice lists. Each group uses native radio inputs and adapts to its pane. For larger verdict lists or a saved verdict outside the catalog, the Argument editor keeps its compact label and select as direct flex children of `.prks-arg-row`. The `required` prop of `PrksField` adds the required marker below and passes `aria-required` to the control.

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

**Library browse headers** keep the order, Cards, List and Select together in Recent, Progress and File type results. The Recently added tab of Folders has the order, Cards and List below the tabs, so the header does not change with the tab. In a narrow pane, use labelled icons with a heavier stroke on the active layout.

**File Types** answers two questions, each under its own heading. **What it is made of** has one card for each format that the Library has, with its symbol, its name and its number: PDF, Video, Sound, Pictures, E-book, Text, Only on paper, No file. Each file has exactly one format, so the numbers add up to the number of files. **What kind of publication it is** has one full-row link for each document type, with the color swatch of the type, an aligned file count and a chevron. Let long names wrap. The page of a format or of a type has **Refine in Search**, which opens Search with the same limit.

**Format and document type as filters.** `PrksKindSelects` is one pair of selects, **Any format** and **Any document type**, for Search, the editor of a Saved View and Progress. In Search and in a Saved View a choice writes `!format video` or `!type film` into the words of the search, and typed limits set the selects, so a link, a recent search and a Saved View need nothing more. With two values in the words, the select reads `As written in the search`. In Progress each option has its number of files, and options without a file are left out.

**Tags** keeps the color and relative usage of each tag in its leading bar. File and folder counts sit next to the name. The pencil and merge controls stay in separate columns with 44 px touch targets. Add columns of tags as the pane widens. When the unfiltered directory has six or more used tags, a Frequent group first lists up to three tags used more than once, most used first. Every other used tag appears once below it in the catalog order. Tags that no file or folder has come last, under **Unused**, with the same controls. A name or alias filter shows one flat list. Exact names and aliases come first, then names and aliases that start with the text, then other matches. Ties keep the catalog order. Enter opens the one exact match, or the only match, and does nothing when the choice is ambiguous. The directory and merge picker share the Publishers filter; in the merge picker Enter picks that tag as the target. The create button in the header opens a row for the name of a new tag, as in **Publishers**; a new tag stands under Unused until a file or folder has it. The empty page has the same button, **New tag**. The pencil opens **Edit tag**: the name with Rename first, then the color, then the other names, and the confirmed **Delete tag** below a line at the bottom. A rename is one step. The former name stays as an other name when a file, a folder or a Saved View uses the tag. When another tag has the typed name, a line below the field says so, and a button offers the merge into it. The color is one of eight squares, saved at once; an outline in the text color marks the current one. Each color has a contrast of 3:1 or more against the surfaces of both themes. A tag with another color keeps it as a ninth square until the user picks one of the eight. A new name or color shows at once in every open view. A target selection always leads to a separate confirmation.

**Aliases in Tags and Publishers.** When the directory has alternate names, the Aliases button beside its count toggles a flat list of entries with aliases. Each row shows the original name followed by its aliases. Emphasize the alias that explains a match. The count compares visible entries with the whole directory. Toggling preserves the pane’s search and pressing Enter considers only visible results. Keep the pencil and merge controls separate and the merge picker independent. A refresh after editing keeps the current view. If the last alias disappears, keep the active button available to return to the full list. Successful publisher creation reveals the new entry unless the user changed the search or view during the request.

**Publishers** opens a row for the name of a new publisher from the create button in its header. The row stays open after Add, so that several names can follow each other, and Escape closes it. The filter orders matches and handles Enter as **Tags** describes. Show the matching alias below the name when it explains a result. The name opens files. Keep the pencil in a separate column so names and counts wrap clear of its 44 px touch target. The pencil opens **Edit publisher**: the name with Rename first, then the aliases. A compact quiet-danger trash **Delete publisher** stands in the dialog header, left of ×, and asks first. While a file uses the name or an alias, it is disabled: its tooltip and a line under the aliases say how many files use it and what to change first. The server refuses the deletion too.

**Name matching.** Every in-page filter and picker finds names as Search does: case and accents do not count, so "culno" finds "Čulno". When two names differ only in accents, a picker lists the one spelled as typed first, and Enter takes it. It still offers to create a name that differs only in accents. Names of people, folders and files match with the words in any order, without commas: “Čolić, Ana” finds “Ana Čolić”. `đ` is the same as `d` and as `dj`, and Serbian Cyrillic the same as Latin: “Djordje” and “Ђорђе” find “Đorđe”. Compare two `nameFilterKey` values with `keyHas`, `keyStarts` and `keyIs`, never with `includes` or `===`.

**Similar names in pickers.** A picker that can create a record lists what exists first and its create row last, below a line. A name that is not the one typed but differs only in accents, or in one or two letters, is marked “similar name”; names under four letters allow no wrong letter. Enter takes the first row that exists, so a create is always a clear choice while a similar name is listed. The Folder search does the same: when no title matches, it shows the similar Folders before its create button.

**Long file lists** draw the first 60 files and add 60 more when the end comes near. At the end stand “60 of 848 files” and the small **Show more files** button for the keyboard, which moves the focus to the first new file. The filter, the counts, Select all, a Shift range and the order work on all files of the list. The selection comes from the data of the list, not from its cards. Every file list uses `PrksWorkList`.

**The shelf of a folder.** Each row of the Folder Library with files shows a small shelf between the name and the counts: one book for each file up to 12 files, and 24 books that show shares from 13 files on, with at least one book for each status that exists. The order is completed and in progress (filled), then paused, planned and not started (outlines), in the colours of the statuses. A folder with only subfolders shows the files below it. The tooltip and the text for screen readers give the numbers. When the page opens, the books rise from the shelf once. The shelf is left out where the list is narrower than 40rem, and in the tree beside an open folder. Offline, a folder whose files changed their status has no shelf. No folder has one from the time PRKS saved such a change until it reads the numbers again, or while the waiting changes cannot be read.

**The place in a list.** Back and Forward return to the scroll position, the filter text and the file that was opened. Any other way to a list starts at the top without a filter: this is the rule for the file lists and for the Folder Library, People, Concepts, Positions, Arguments, Projects and Notes. Each visit has its own place, also when the same list is open twice in the history. Each tab and pane keeps its own places. When the opened file moved in the list, as in Recent, the list scrolls to it.

**The folder list beside an open folder** starts with the open folder in the middle and its parents open. It moves only when that row is not in view, and never moves the page.

**Search results** keep the result count with Cards, List, Save View and Select. The results of a tag, also in a Saved View, list the tagged Folders by path above the tagged files. On the Search page the count holds both. Cards, List and Select are for the files. When a word of the search is not in the title or a credit, the card names the field that holds it in place of the abstract excerpt, such as “Journal: The Philosophical Review”, and marks the words. A match in the abstract, My summary, the file notes, the PDF text or a transcript is named without its text. A result whose match is in the PDF text, a transcript or the file notes opens there: Find holds the words and shows the first match with the count. The focus stays off a text field on a touch device, and the remembered page of the PDF changes only when the reader moves the document. On a narrow pane, give the heading its own line. A “!” in the search field opens a list of the limits, such as `!a` for the author, under the field; Tab or Enter completes, Escape closes the list and keeps the text. Each limit of the submitted search is a removable label beside its text. A “!” word that is no limit is searched as text, and one line says so. Keep All fields and Advanced available as direct buttons. Switching modes preserves the draft until submission. Both have the selects for format and document type under their fields. Advanced has an `On paper` box beside them; ticked, it opens a field for the place. Save View uses the displayed results. A tag search keeps its tag heading and has no free-text form. A search for words alone has the content tabs **Files** and **Highlights** under its form, each with its count. Highlights lists the marked sentences and the saved Passages that hold the words, as rows with a thin line between them: the color with the icon of its meaning, the sentence with the words marked, then the title with the page, then the comment. The whole row is one link, which opens the PDF or e-book at that place, and Back returns to the same tab. A menu above the list shows one meaning. The file controls belong to Files only. A search opened from a Saved View names that view above the heading, with a link, and keeps it while the criteria change. When the submitted criteria differ from the view, **Update view** saves them into it and shows the view; Save View then reads “Save as new view”. A view that changed elsewhere is not replaced without a second press: the message gives its new criteria.

**Tabs of the Search page:** A search with words has the tabs **Files**, **Highlights** and **Notes**, each with its count. `!h` opens Highlights and `!n` opens Notes; any other search opens Files. Each visit of a search keeps its tab. Highlights and Notes look for the words of `!h` and `!n`, else for the text of the search. Every other limit says in which files, so free Notes are missing then. A tab without words to look for is missing, and with an author, a publisher or **On paper** there are no tabs. Notes lists free Notes and file notes together, the one changed last first: an icon and a word for the kind, the title, and the line that holds the most of the words, all words marked with `--search-mark`. Highlights and Notes show 50 rows, and a button loads the next 50. A note opens there with Find, as a file does.

**Saved Views** use one link per row for the name and search summary. Show the full name and up to two lines of criteria. Edit exposes every filter. Place Edit and quiet Delete beside it. The detail header shows the saved criteria and the result count under the name and keeps Cards, List, Open as Search, Select, Edit and Delete together. In the editor, use labelled segments for All, Advanced and Tag with native radio navigation. Keep Author and Publisher side by side and allow Enter to save from text fields.

**Thumbnail lifecycle** on the shared thumb slot: `loading` (skeleton) → `ready` | `error` (Unavailable) | `empty` (no applicable preview / offline suppress). The drawn cover stands in the slot in every state except `ready`; while a picture loads it waits 0.3 s, so a quick picture shows nothing before it. A failed picture keeps the drawn cover with the label **Unavailable** on its lower left corner. Do not treat a white PDF page as unavailable. PDF thumbs stay `object-fit: contain`; video stays `cover`.

**Navigation:** card content is a real internal `<a class="work-card__link" href="#/works/:id">`. `.project-card--work-card` stays the bulk-selection container; the injected checkbox is a card child **outside** that anchor. The accessible name of the link is the title. Its description is the visible text of the card, by `aria-describedby`: credit and year, status, type, format, then the date or context. In Select mode the checkbox has the same description. While bulk selection is active, a plain click anywhere on the card and Enter/Space on the card or its Work link toggle selection instead of navigating. A modifier click or a middle click still opens the Work. The checkbox target is 28 px on desktop and 44 px on narrow and touch screens. List rows reserve a gutter for it, and a selected card tints its cover. In Select mode only selected cards have a tint. The card under the pointer keeps its plain fill and gets a neutral border, and a focused card shows the focus ring.

**Preview:** moving the pointer over cards opens nothing. A card with a thumbnail shows a small **zoom-in** button on its cover while the pointer or the focus is on the card. The button, or `P` on the focused Work link, opens a dialog with the title, the page of the thumbnail at a size to read (its own width of 560 px, or as high as the window allows), `PDF page N` and a primary **Open file**, which has the focus. Escape, `P`, the scrim and the header close it and return the focus to the card. A video keeps its landscape shape and has no page line. The button is a pointer shortcut and no tab stop; it does not appear on touch screens, on a card without a thumbnail, or in Select mode, where `P` does nothing too. A click on the cover still opens the Work.

Bibliographic identity precedes contextual metadata. The card reads, top to bottom:

1. Title (`.card-title`), clamped to 2 lines; the full title stays in a `title` attribute, never truncated in data.
2. `.work-card__meta` — stable bibliographic identity only: Author/Editor fallback credit line, then year.
   On a Person page the card leaves that person out: `with` and the other authors, or only the year (`personWorkCredit`).
3. `.work-card__context` — route-specific, lower-emphasis context (added/opened date, search abstract excerpt, Person credit/role). This is what `options.subtitle` renders into; it is never concatenated into `.work-card__meta`.
4. `.work-card__badges` — Progress status and document type. They stay at the bottom; do not promote them above the title.

In Recent, pair a clock with the localized date and time. In Recently added, pair a calendar-plus icon with the date. Keep these timestamps small and use secondary text for contrast. Allow the date to wrap in narrow lists. Keep the full localized subtitle as the link description, tooltip and visible fallback when the icon is unavailable.

Thumbnails carry a source class (`work-card__thumb--pdf` or `work-card__thumb--video`) from already-known `source_kind`/`file_path` data — no extra request to determine it. PDF thumbnails get a neutral padded frame (`object-fit: contain`, page visually separated from the frame) so a bright page doesn't read as a full-bleed photo in dark mode; video thumbnails stay `object-fit: cover`, full-bleed. Thumbnail `alt` stays empty — the card title is the semantic identity, not the image.

**Drawn covers.** A card without a picture shows a cover that PRKS draws in the browser (`PrksDrawnCover`, `drawn-cover.ts`), so it is there offline too, and nothing is stored. The colours come from the document type (paper: 18% of its colour on white; text and pattern: 80% of its border colour on black), the pattern comes from the title: circles, diagonal lines, dots, waves, bars or stripes. The same title and type give the same cover on each page and device, in both themes. The title, up to four lines, and the author with the year stand above the pattern, at a contrast of 4.5:1 or more; a long name becomes shorter, never the year. A year in words that is too long for that line has its own lines, and the title gets fewer. A video is a dark strip of film with a play sign, and the pattern of its title stands quietly behind the sign. An entry without a file has a dashed frame in place of the spine. In List the cover has no text and a larger pattern. Drawn covers are hidden from assistive technology, because the title follows.

- **Movement:** when a list opens, the covers of cards without a picture rise into place one after the other, once. A cover that only waits for a picture stands still. Sorting, filtering and more cards do not play it again. Under the pointer, and on the focused card, a cover lifts by 5 px. With reduced animations no cover moves, also when the choice changes while they rise. All of it stays inside the cover area.

**Format on the cover:** `.work-card__format` stands on the lower right corner of each cover: `PDF, 4.2 MB`, `Video, 48 min`, `Pictures, 12`, `No file`. It is white text on `--cover-badge`, the same dark fill in both themes, so its contrast does not depend on the picture (WCAG AA). It is text, not a picture, and part of the description of the card link. In List it is the last column, and it is hidden where the list is narrower than 580 px. A video of a site has no length, because PRKS does not store it.

**Range selection:** Shift+click selects all visible cards from the last changed card to this one, in the order on screen, and marks no text. Shift with an arrow key selects the focused card and the next one, and moves the focus. A live region announces the count.

**Sort:** each list with Cards and List has one Sort control beside them (`PrksWorkSort`), when it has more than one file. A select names the field: title, first author, year, date added, last opened. An arrow button names and reverses the order. A new field starts in its usual direction: names from A, dates from the newest. Search and Saved Views start with "Best match", the order of the server, which has no direction. Entries without the value come last in both directions. The browser keeps one choice for each kind of list. Names compare without case or accents, and numbers in names compare by value (`prks.name_order` in PostgreSQL, `prksCompareNames` in the browser).

**Menu:** A card has one menu, “…”. The right button, a long press and Shift+F10 open the same menu. Its groups always have the same order: open, change, copy, select and delete. A card has no other buttons except the preview and the box of Select. A click on the card still opens the file.

### Panels

```text
.prks-panel
.prks-panel__header
.prks-panel__body
.prks-panel__footer
```

Use for right-panel cards, grouped metadata, local editor/tool sections, and secondary detail surfaces. Do not nest bordered panels endlessly. Prefer one border boundary per meaningful grouping.

### Local / content tabs versus workspace tabs

These are different concepts. Mixing them breaks the workspace. Workspace tabs are in [Tabs and split view](docs/ui/tabs-and-split-view.md).

**Local / content tabs** switch content inside a component (example: the Arguments kind filter). Canonical:

```text
.prks-tabs
.prks-tab
.prks-tab.is-active
```

### Command palette

Keep **Search or jump** as the accessible dialog and input name. Show it once in the empty field. Create, new-tab and split modes retain a visible heading as you type. Clear search sits inside the field and returns focus to it with the first result selected. Close sits outside the field and restores the opener. Tab and Shift+Tab cycle through the dialog controls. Arrow keys and Enter use the existing ordered options. While the text ends in a “!” word, the options are the search limits; Tab completes one, and the first Escape closes only this list. A search with a limit shows files alone.

**Add by DOI or ISBN:** When the text is a DOI, an ISBN or a web address with a DOI, the first row is `Look up this DOI` or `Look up this ISBN` and names the service it asks. PRKS asks the service only after that choice. The found entry stands on one row of up to three lines: the title, then the people, year and journal, then the service and the folder it goes to. It has an `Add` mark in the accent colour at its end, and Enter or a click on the row adds it. The next row adds it and opens Edit metadata. An entry the library has already stands there instead, under `In your library already`, and opens. When the service does not know the number, or when there is no connection, the row says which of the two it is, and `Add it by hand` opens New File with the number filled in. These rows wrap. A Reader does not see them.

When arriving results remove the focused Split or New tab button, return focus to the query. An open confirmation or unsaved-changes prompt takes precedence over the palette.

Before typing, the list starts with what the user does next. **Continue** holds the last four files and Projects, without the page that is open in the focused pane, so Ctrl/Cmd+K and Enter go back to the last file. **Pinned** follows with the first eight pinned places. **Last searches** holds three, and a **Clear** button at the end of its heading. **Create** follows, then every place of the sidebar in the groups of the sidebar. A page number, a day or a number of results stands at the end of its row. The user's own last files and searches are the same on all their devices and are shown to no other member.

While the user types, commands come first, as before. Every page of Settings is a result (`Settings › Reading & layout`), and so are the theme, a backup download, the import and Sign out. A command that cannot run now stays in the list with the reason under its name; Enter does nothing there. A command that deletes something is never a result, and Sign out only leads to its question or button in Settings.

The footer shows keys in key boxes (`PrksKey.vue`, also used in **Keyboard shortcuts**), each beside its action: Open, New tab and Split at the start, Move at the end. It names only what works for the highlighted row, with the signs of the computer (⌘ and ⌥ on a Mac).

A listbox owns only options and groups. The Clear button stands beside a group, so an empty `role="listbox"` element owns the groups through `aria-owns`, as the tab strip does with its tabs. Screen readers hear the name of the group and the number of results.

**Ctrl/Cmd+K** opens the palette from every place, text fields and the file notes editor included. The exception is Ctrl+K in a text field on a Mac, which deletes to the end of the line; Cmd+K opens the palette there.

Show search scopes in two columns with distinct icons. Keep the full query in each scope's accessible name and tooltip. Results and toolbar buttons have at least 44 px of height on narrow and touch screens. The phone footer keeps the current workspace location without the desktop shortcut list. When a software keyboard reduces the visible area, the palette follows the visual viewport, hides the hint strip and leaves results scrollable between the input and active action. Keep the active file and action on one line, truncating long labels with an ellipsis while preserving their full names and tooltips. Restore normal layout when the keyboard closes, the palette closes or the user pinch-zooms. Composition keys belong to the input method.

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

A PDF toolbar with no room for its controls wraps to a second row. Every control stays inside the pane; none is cut off or needs a horizontal scroll. More tools (⋯) is in every PDF reader, also where the file is only shown. In a Work reader 840px wide or narrower, Highlight, Underline, Undo, Redo and Download PDF move into it, so the toolbar keeps one row on a phone held sideways. A reader 520px wide or narrower gives its height to the page: Zoom in and Zoom out move into the zoom menu, and in a Work, Previous and Next page move into More tools. Those four keep their menu open for the next press. Each entry of More tools shows its icon and its name. The toolbar then fits one row down to a 340px phone. A toolbar menu that is taller than the reader scrolls. On a device with a touch screen every toolbar control and menu entry is 44px high. A reader 520px wide or narrower then moves Pointer and Pan into More tools, after the page buttons, and its buttons are 40px wide, so that the toolbar still fits one row down to a 360px phone.

Do not add a third in-pane title row. Right-panel Details may still show the Title field for editing — that is metadata, not chrome duplication of the tile header.

**Contextual Back:** A detail page starts its title row with a back arrow (`.page-header > .prks-nav-back`): an icon link of 32 px, 44 px on a touch or narrow screen, centred on the first line of the title. Only the arrow is a link. Its tooltip and accessible name are “Back to” and the destination: the page the user came from, or the list of the record. The header content stands beside it, and a second line of the header (record kind above, counts below) starts at the title, not under the arrow. The `.prks-nav-back-row--work` row is for stacked PDF-without-header navigation. In a Work 520px wide or narrower it also shows the title; a long Back label takes at most 45% of the row. In a low window the arrow alone stands at the start of the PDF toolbar. In **tiled** mode, suppress it — workspace tabs and pane chrome already provide orientation. Do not remove Back from stacked PDF Works.

**PDF viewer in tiles:** Inside a tiled Work pane, the viewer must honor the pane’s height (`min-height: 0` on `.prks-pdf-viewer`). A large vendor min-height must not force Secondary panes to clip or waste chrome.

**Annotation drawer:** Keep the page jump, Copy link, comment and delete actions available without hover. Comment and delete use compact buttons with text fallback. The PDF toolbar Annotations control opens the list on the PDF pane. Work Details stays the metadata panel. While that tiled panel is open, the toolbar control stays at the start of Secondary PDF toolbars so it remains in the part of the pane the panel does not cover. Overlay is absolutely positioned inside `.work-pdf-pane` and does not change the viewer’s width, zoom, or reading position, and does not recreate the viewer. Pin, on a wide pane, places the list in the pane’s row so the viewer box actually narrows; Fit Width and Fit Page recompute from that box, and an explicit zoom percentage stays. The list width is resizable and remembered on this device. A narrow pane stays overlay. A phone-width window, or Force mobile layout, uses a full-pane sheet. Pin and unpin do not recreate the viewer. A `[[pdf:id]]` link in file notes follows the usual link clicks. An annotation of the open PDF shows in place; one of another Work opens that Work at the annotation. A link that leads nowhere says why.

**Annotations control:** Except beside an open tiled panel, it is the last control of the PDF toolbar, at the right end. It opens and closes the list, so the list has no Close button of its own. Escape in the list also closes it. The list starts at the lower edge of the toolbar, at the toolbar's present height, as an overlay and as a sheet. The toolbar and its menus thus stay usable.

**Reading keys:** While the PDF pages have the focus, after a click in them or with Tab, Up and Down move by a small step, Left and Right move a page wider than the pane, Page Down and Space move by a screen, Page Up and Shift+Space move back, and Home and End go to the first and last page. With two pages side by side, Page Down and Page Up move by a pair, and Space still moves by a screen. A screen keeps a tenth of the old one in view. Only the focused reader moves, and a text field or a button keeps its own keys.

**Selecting by sentence:** `S` selects the first sentence in view, or the sentence of the text that is selected already. “Select by sentence” in More tools does the same. Then Down and Up go to the next and the previous sentence, Shift+Down and Shift+Up add and remove one, and Right and Left add and remove a word at the end. Headings and lines of verse count as sentences, and the selection can go over columns and pages. The usual selection color stays, with a frame of the focus color around each column of it, and the pages follow. The menu of the selection stays closed, so that it covers no text: Enter opens it with the focus on its first button. After an action, and after Escape in the menu, the focus is on the same sentence again. A digit marks the sentence in that color without the menu, also when the reader goes on while PRKS stores. A bar under the pages names the keys, and the pages end above it and above the notes. Escape or a press on the pages ends it, and the reading keys are back. A screen reader hears each new sentence, and the word at a change by word. On a page without text the bar says so.

**First zoom:** Until the reader chooses a zoom, a PDF fits the width up to 150% and stands in the middle of the pane. A chosen Fit width has no limit.

**Pages side by side:** The zoom menu has One page, Two pages, and Two pages with a cover, where the first page stands alone. The choice is remembered for each file on this device, with the zoom. Two pages stand side by side only where both fit at 70% or more. A narrower pane shows one page, keeps the choice, and shows the pair again when it is wide enough. The menu then disables the two choices and says why. Choosing two pages keeps the zoom when the pair fits, and fits the width when it does not. The page box names the left page and the last page of the pair: `3–4 / 20`. A PDF with one page does not offer the choice.

**Last page:** A PDF opens at the page that the account read last, on any device. The page goes to the server without a message or a control, also for a Reader. A page read offline goes out later, and the page that was read last wins. An open PDF never moves because another device turned a page.

**Zoom memory:** A PDF opens on this device with the zoom that was used last. Fit width and Fit page are remembered as fits, so they follow the size of the pane. Fit width uses the page width that most pages of the file have, so one fold-out does not make every other page small. Of several equally common widths it uses the widest. “Remember PDF page and zoom per file” in Settings turns this off together with the page.

**Outline panel:** The PDF toolbar Outline control opens the document outline as a tree on the left of the pages. It is an overlay, so it does not change the viewer's width, zoom, or reading position. Choosing an entry scrolls to its destination and keeps the zoom. A viewer narrower than 640px closes the panel after the jump and moves focus to the pages; a wider one keeps it open. While the outline is open, Find in document wraps into the space to its right, so neither covers the other. In a narrow viewer that space is too small, so opening one closes the other. A viewer that narrows with both open keeps the one that holds focus. The entry of the place in view is marked: it is the last entry whose destination is above the reading line. The panel opens with that entry visible and focused, and the mark follows the reader. When its branch is closed, the nearest visible parent has the mark. A change of the mark opens the parents once and never closes a branch or moves the focus. The tree follows the ARIA tree keyboard pattern (arrows, Home, End, Enter, Space). Escape closes it and returns focus to the toolbar control. A PDF without an outline says so in the panel.

**Map of the document:** A PDF with 10 pages or more has a strip of 26px at the right edge of the reader. It stands for the whole file. It is beside the pages, so it covers no text, and the menus and the find bar stand left of it. The first outline level with more than one entry is a column of blocks in two greys, so a file with its whole outline under the title shows its chapters. Annotations are short marks in their color, with an edge that is visible on the light and the dark strip. A frame shows the part in view and follows each scroll. The results of Find are thin lines over the whole strip, as long as Find has results; the current one is thicker. The color of a line can also be the color of a highlight, so the form tells them apart. Marks closer than 6px are one mark with their colors side by side. The pointer on the strip opens a card with the chapter, the page and the start of the text. A click goes there, moves the focus to the pages and offers the way back. “Map of the document” in More tools turns the strip off on this device. A window 640px wide or narrower, a phone held sideways, and a tile narrower than 360px show neither the strip nor the choice. The strip is not in the keyboard order and hidden from screen readers: the outline, the annotation list and Find say the same.

**Page labels:** A PDF with page labels shows the label of the current page in the toolbar page box and its position beside it as `PDF 6 / 240`. A viewer 860px wide or narrower shows the position as `#6` and keeps the page box at most four characters wide, so the toolbar is no wider than for a PDF without labels. A PDF without labels shows `6 / 240`. A page without a label shows an empty box with the position. The box takes a label, or `#` and a number for a position. In a PDF with labels a number without `#` is a label, never a position. A label that more than one page has opens a menu of those pages under the box; the viewer does not choose one. A label can read as a position (`#2`): the menu then lists the page at that position and the pages with that label. A box left as it was shown does not navigate when focus leaves it. A label that no page has shows a message under the box and does not navigate. The outline and the annotation list show the label and keep the position (`Page iv (PDF 6)`). In Work mode the position beside the page box is the Page numbering control: it opens the Page numbering dialog, and its tooltip gives the full position. The toolbar MUST NOT get a separate control for it, because a Work toolbar has no spare width at the default reader size. In the other modes the position is plain text.

**Download PDF:** More in Details and the PDF toolbar open one window, also for a Reader. It shows the details that go into the copy, so the user sees what other programs will read, and says that the file in PRKS does not change. Tags are private until the user ticks Include tags, with their names below the box. A signed, protected or unreadable file gets no copy: the window says why and offers the file as it was added. When some highlights are not in the file yet, it says so until they are, and the button says Download without them.

**Way back after a jump:** A link in the PDF, an outline entry, a page typed in the page box, an annotation, a Passage and a Find result are jumps. Each jump keeps the place it left, and steps from one Find result to the next are one jump. For 8 seconds after a jump, and while the pointer or the focus is on it, a quiet button over the pages says `Back to page N`. Alt+Left goes back and Alt+Right goes forward while the focus is in the reader; without a place in that direction the key does nothing, and the browser does not leave the file. After a link jump the pages have the focus.

**Page color:** The zoom menu has Page color with White, Warm and Dark. Warm lays a paper tone over the page. Dark inverts the page and keeps its hues, so pictures are inverted too. The choice is per theme and is remembered on this device. White is the first choice in both themes. It changes only the screen: the file, a saved copy and print stay as they are.

**Looking up a word:** When the selection in a PDF is one word or a short phrase, the menu of the selection has the button **Look up** (an open dictionary with a letter). It opens a card in place of the menu, at the word: the basic form, its sound and its kind, up to three senses, the translations with the first one in bold when the app is in another language than English, then the second entry, and “N more entries” for the rest. Under it stand “In this Library: N files”, which opens a search, and **Concept**, which creates a Concept with that name, or a link to the Concept that has the name already. The dictionary of the file's language comes first, then the word as it is spelled, then the language of the app. **Language** in the metadata of a file is a list of languages by name, `Not set: Look up follows the app` at first. The last line names the source. The card is at most 420px wide and high, never larger than the free part of the reader, and scrolls inside. It takes the focus when it opens. Escape and the close button go back to the menu, with the focus on Look up. A word without an entry shows the nearest words as buttons. Without a dictionary an owner gets a button to Settings, and another member reads whom to ask. Without a connection the card says so and offers Try again. When text is selected by sentence, the word is the last one of the selection, so the keyboard reaches every word. A Reader's selection menu has only Look up, when the selection is a word or a short phrase, and Copy.

**Copied text:** Copy in the selection menu, Ctrl/Cmd+C, Save as Passage and every later way to take text out of the reader give one text: a paragraph has no line breaks inside, an empty line separates two paragraphs, and a word that was cut at the end of a line is whole. Verse, lists, headings, tables and code keep their lines. When the page does not show clearly that the text goes on, the break stays. Shift with Copy gives the lines as they are on the page, and the tooltip of Copy says so. Text of saved Passages never changes.

**PDF without text:** A scan has no text to select, find or index, and the reader says so instead of failing silently. The first drag over a page without text shows a notice over the pages, once per opened file: `This PDF is a scan without text.` when no page has text, or `This page has no text to select.` for one page. In a Work the notice offers Transcribe a region. Find says the same in place of `No matches`, and names the number of pages without text when only some have none. While a region is drawn, the notice says what to do and that Escape cancels. Work Details says `Scan without text. Search does not find its content.` once the server has read the whole file and found no text. A file that could not be read, or was not read yet, MUST NOT be called a scan.

**Find in document:** The toolbar Find control (search icon, tooltip naming Ctrl+F) and Ctrl/Cmd+F anywhere in the PDF pane, including the focused pane itself, open the find bar and focus its field. The first match of each query, and each Next or Previous, scrolls into view. Each match has a dark blue frame and no fill, because every light color can be a highlight. The current match has a thicker frame and a blue tint. Closing the bar returns focus to the pages.

**Highlight colors:** Each color of the highlighter has a meaning, first Claim, Evidence, Definition and Question. A color is always shown as a square of that color with a dark border and the icon of its meaning in it. The name stands beside or below the square, so the color is never the only sign. The menu of a text selection starts with one row of these squares: one press, or the digit of the square while the pages have the focus, marks the text. The square used last has an outline in the text color. The Highlight button in that menu and in the toolbar uses it too. In the toolbar a line under the icon shows it. The comment popup of a highlight has the group `Meaning` with the same squares and `No meaning`. A choice there is saved at once and leaves the comment draft alone. The annotation list shows the square on each highlight. Above the list, one toggle for each meaning in the file, with its count, shows only those highlights. The toggles are absent when all highlights have the same meaning. `Highlight colors` in Settings > Reading & layout changes the names, icons and colors for the whole library, up to eight, and only an owner can change them. A highlight keeps its own color and its meaning. A highlight from before, or from another program, has no meaning. The squares keep their colors in the dark theme.

**Marking text again:** Text that is marked already is not marked twice. A Highlight or Underline inside markup of the same look and meaning selects that markup and opens its comment. A selection that reaches past its end makes that markup longer. Its comment stays, and one Undo takes it back. When the text reaches two comments, the second annotation stays as it is, so no comment is lost. Highlight over Underline keeps both. While Highlight or Underline is active in the toolbar, a drag can start on marked text; with the Pointer, a press there opens that markup. Markup of another author, or with another look or meaning, is never changed: another person or program made it.

**Passages:** The page reference jumps to the capture when the reader has its current file. Keep Capture again labeled beside the compact title and delete actions. Show two to four corrections directly when moving project links. The selection menu of the reader has Save as Passage, after Highlight and Underline. It is present in Work mode only. A saved Passage appears in the Passages card of Work Details. The selection stays, and its menu changes to one row that says `Passage saved`, for a screen reader too, with Insert in notes and Use in an argument beside it; the comment popup says the same in place of its Save as Passage. The row leaves with the selection, and Escape ends both. Insert in notes puts the quote and its source at the caret of the pane's notes, or at the end when nobody has put a caret there, and says which; the caret then stands below the quote, except on a touch screen, where the focus would open the keyboard. Use in an argument opens the research picker with the quote above the search: an Argument or Stance of the list, or a new one with the typed name, gets the Passage as a source with its pages. The row then names it. After one action the other one stays, so a Passage can go into both. A source that quotes a Passage shows the quote under the file on the page of the Argument, with Go to page while the file holds the captured document; in the editor its row shows the start of the quote, and choosing another file or Passage replaces it. The reader shows no dialog for a save. A capture that PRKS cannot save opens the alert dialog, because the reader has no inline surface for it. The Passages card lists each Passage with its quote, its page and its state. Go to page moves the reading position of the pane that owns the Work and keeps the zoom. The title editor opens in the row. Delete asks with `Delete Passage`. The comment popup keeps a labelled quiet-danger Delete annotation and an icon Cancel in its header, apart from the save actions under the comment. For a text markup annotation (highlight, underline, squiggly, strikeout) those save actions are Save as Passage, then Save comment; a shape or ink has no Save as Passage. Save as Passage saves the text that the annotation marks and keeps the popup open. While that save runs, the action is busy with the label `Saving as Passage…` and takes no second activation, also when the popup of that annotation opens again. A row adds `Now page` with the label that its page shows now, when that label is not the captured label. A capture that the server refused stays above the list with the reason, its text, Copy text and Discard; Discard asks with `Discard capture`. Capture again on a row asks the user to select the right text in the PDF; the next capture corrects that Passage, and the row keeps a Cancel until then. A corrected Passage stays in the list and says that a later capture corrects it. The reader underlines each Passage of the file it shows; the marks take no pointer input. Transcribe a region in the heading row of the card moves the focus into the reader and lets the user drag one rectangle on a page, with a crosshair pointer, above the page's annotations and menus. Escape in the reader or Cancel beside the card's hint ends the pick; the hint and Cancel leave once the rectangle is picked, and Transcribe a region stays disabled until the text is saved or cancelled. The text prompt then takes the typed text, and its confirm control is `Save as Passage`. A capture that PRKS cannot save opens the prompt again with the typed text and the reason; when that refusal ended the correction, its confirm control is `Save as a new Passage`.

### File notes presentation

File notes remain TabContext-owned (drafts, sync, editor). Presentation only:

| State | Presentation |
| --- | --- |
| Collapsed | Tiny disclosure: one compact row at `--control-height-sm` (28px). Label + expand control + compact save/sync cue (short status text and/or quiet sync dot). Truncate long copy; do not hide all note/save/sync feedback, and do not restore a verbose status row. Discoverable, not a second title bar. |
| Collapsed, beside the PDF | Rail at `--control-height-md` (32px): the expand control on top, then the save/sync cue and the label as vertical text, not clipped. The split handle is absent, so the kept width cannot change. |
| Expanded, wide container (≥ ~720px), **stacked** | Sidecar beside the PDF (side split + `.work-split-handle`). A docked Details panel that takes this width closes first, unless the user opened it (see **Notes before Details**). |
| Expanded, **tiled** pane (any width) | Drawer overlay — always. Never a side strip against the Main/Secondary separator (that stole divider pointer hits and stole PDF width). The “File notes beside PDF when narrow” preference does **not** apply in tiled mode. |
| Expanded, narrow stacked container (&lt; ~720px) | Drawer overlay over the PDF. The Settings toggle “File notes beside PDF when narrow” may force a sidecar on narrow **stacked** widths only (container-aware, not phone-only; never overrides tiled). A container narrower than 416px has no room for both and keeps the drawer. |

**Video:** The player has the shape 16:9 and takes the full width of its column, unless the window is too low for that. Beside a video, Notes start narrower than beside a PDF (30% instead of 38%, never below 280px), so the player is larger. Where Notes would be a drawer over a PDF, they stand directly under a video and take the rest of the height; where both do not fit, the video becomes smaller first. They start open there, also on a phone. Nothing from another site loads before Play: in place of the player stand the saved picture, dimmed, one button “Play from <host>” and a sentence that names what the site can then see. The words are light on dark in both themes, as on a player. Below it, “Always play <site> here” is a choice of this browser. A video of a site that the Owner added looks the same; the words name the host that sends the player, and another host is a new choice. When a site is switched off or removed, its video becomes a link at once, also on a page that is open; on another device within a minute. An item of the Internet Archive can be a book or a list of recordings, so its player takes the height of the column instead of 16:9, and the words say Open, not Play; where Notes stand under it, it keeps at least half of the height. The header has “Open on <site>” beside the title: a page cannot tell reliably that a player failed. It opens a new browser tab. Without a connection the plug picture, a sentence that the notes still work and Try again take the place of the player. A player that is already there stays when the connection goes, because only the PRKS server can be away.

The collapsed Notes row shows a short save status (Saved, Saving…, Saved locally, PDF not updated, Not saved, Conflict, Offline, Read-only). The full status stays its accessible name and tooltip. A Notes pane beside a PDF is at least 280px wide; a narrower saved width becomes 280px. At that width the title with its controls and the formatting toolbar each take one line, and the counters, which need more than 320px, are hidden. The saved badge shows its text when there is room beside the title, else its dot with the text as a tooltip. The formatting toolbar never wraps: tools without room move into its More tools menu, which names each one. Live, Source and Preview stay in the toolbar. Of the others, Concept and Argument stay out of the menu the longest. Above the on-screen keyboard the row scrolls instead.

An expanded Notes pane beside a PDF has a Show notes only toggle. It covers the PDF with the editor and restores the split on the next press or on Collapse. The PDF viewer and the editor stay mounted, so the page position and the draft survive.

**Comments beside the pages:** Where the Notes pane stands beside a PDF, its header has one button that changes the column between `File notes` and `Comments`. The button names the other view. The choice is remembered on this device. A link that opens the file at a place in its note shows the notes of this file and leaves the choice. The editor stays mounted, so its text, caret and unsaved changes survive. Find, Show notes only and the formatting tools belong to the notes and are hidden with them; the save cues stay. In Comments each comment of the pages in view is a card that starts 28px above the first line that it belongs to, and a thin line in the dark form of the highlight's color leaves the text there and rises to the head of the card at 45 degrees. On the dark column the line has the highlight's color. The line runs in the gap between two rows of text and does not strike out letters; in the next column of the page it changes to the nearest gap. Lines never lie on each other: of several marks in one row the last one sends its line out below the row and the others above it, and lines that go far down or up each have a track of their own beside the cards. The cards move in the same frame as the pages. A card that would cover the one before it moves down. The card in focus stands exactly beside its text, and the cards before it move up. A card shows the soft square and the name of the meaning, or else the kind of the annotation, then the date and the comment, up to ten lines until it is in focus. A press on a card selects its highlight, and a press on a highlight opens its card. In focus, a card is the comment box: the same box, with the same draft, that stands over the page while Notes are shown. The open comment stays whole inside the column while its text is in view, and scrolls when it is longer than the column. A press on another card asks before it discards an unsaved comment. A highlight without a comment has no card. The wheel over the column moves the pages. Where many comments stand together and the last ones hang below the column, it first moves the cards until they can be read. A drawer, a tiled pane and a phone have no such column and keep the comment box over the page.

While an on-screen keyboard covers the page of a touch-first device, the focused Notes editor fits the visible area above it, and Hide keyboard closes the keyboard. The frame keeps at least one visible line around the caret, also when a notice appears above the editor while typing. The header stays one row: save and sync cues sit beside the title and are shortened. An annotation conflict shows only the short `Conflict` cue, and draft review waits; their buttons return when the keyboard closes. The unprotected-recovery warning stays visible on one line.

An open note and the Reminders of a file follow the newest saved text while PRKS is online. PRKS looks after a save in another window of the browser, when the window gets the focus, when the connection returns, when the note is used after a pause, and every 30 seconds while the page is visible. Without own changes the new text appears by itself, the caret, the reading position and the own undo steps stay, and the save line says “Updated” for four seconds. A note with own changes keeps them; its save never replaces a text that this window did not show.

While a note opens, the Notes pane already has its final place and size, and the PDF beside it keeps its width. The tools are visible and inactive. After 300 ms the pane shows “Opening your note…” and a picture of a pen that writes lines; its loop has no visible restart, and with reduced motion the finished lines stand still. The pane takes no text before the editor is there. The editor takes the focus only when the user had already clicked or tabbed into the note. When the editor cannot start, the pane says so, shows the note as text for reading, and offers **Try again**.

Collapsed disclosure must stay visible in every Work that has Notes. Reclaimed space goes to the PDF (or existing research context), never to empty decorative padding.

**Details button:** The ribbon has the Details button at every width, on each page that has a Details panel, always as its last control. On a wide window it closes and opens the docked panel, and the page takes the room. The choice is remembered on this device and is the same on every page. A closed panel keeps its content: an edit that is not saved and a Graph selection are there when it opens again. The docked panel has no Close button of its own.

**Notes before Details:** Where the notes do not fit beside the file only because the docked Details panel is open, the panel closes for that page and the notes stand beside the file, as at 1280×800, 1180×760 and 1024×768. This is automatic only while the user has not chosen: a panel that the user opened there stays, and the notes are then a drawer. A panel that the user closed stays closed on every page. To open it on a page without open notes gives the automatic behaviour back. On a page without open notes the panel is back.

**File layouts:** The tab bar has one segmented group beside Split, on file pages only: **Read** (only the file), **Read + notes**, **Everything** (with Details). F8 goes to the next one and Shift+F8 to the one before, also while the notes or the PDF have the focus. A layout never discards an edit in Details, and it keeps the page of the PDF, the text of the note and the caret. When Read hides a note that had the focus, the PDF pages get it, and the note gets it back with the next layout that shows it. On a wide window the layout is for all files on this device; on other pages the Details button decides. The Notes and Details controls stay: when they give a mix without a name, no segment is selected. In split view the group acts on the focused pane. A small window starts with Read, except for a video: its notes stand under the player and start open. The labels are hidden when the main column is 1000px wide or less, and on a phone the layouts are in the menu of the tab bar.

In the dense tiled desktop shell (and on mobile), the right Details panel is a dismissible, fixed-position overlay (`position: fixed`, slides via `transform`), not a layout participant — opening or closing it never changes pane widths, split ratios, or workspace canvas width. It closes via Escape, the Details ribbon toggle, or an explicit Close (`×`, labeled "Close details") in its own header, all routed through the one canonical `prksToggleRightPanelOverlay()` path. Closing the panel is purely a visibility change: it must not clear a Graph node/edge selection or any other owning route's state — reopening the panel restores whatever it was already showing.

Details belongs to the page in the main area. While another page loads, the panel is empty and keeps its place, or it is hidden when that page has no Details. Where the old page stays on screen until the new one is there, as from a Person to People, its Details stays with it. After a failed load, on a “not found” page and on a page that is not available offline, it is hidden or tells only about that page.

**Suggestions after `[[`.** The list has the look of the app's other lists: at most eight rows, each with the icon of its kind, the name in full on up to two lines, and a second line that tells records of the same name apart (author and year, or the Folder). Without a query, the files opened last come first. A chosen file or person is written with its id (`[[work:W-…|Title]]`), so the link stays when the title changes and the preview shows the present title. A plain title that several files have opens the search for it, marked `(?)`.

**Places in a source.** A note can point to a page of a PDF and to a moment or a span of a video. The tool with the pin, **Insert place**, puts the present place at the caret. When more than one file with a place is on the screen, or the video has not told its time, it opens a menu with one row for each file, the file of the note first. A comparison of two pictures has a row for each of them. In the text the place is `[[work:W-…#page=214|page 214]]` or `[[work:W-…#t=754|12:34]]`, and for a marked part of a picture `[[work:W-…#page=2&region=RG-…|page 2, region 1]]`, whose label is the name of the place when that part is a place on a map, and for a tour through pictures `[[work:W-…#tour=PT-…|name of the tour]]`; the label has the printed page number, and the title of the file when it is another file. In the preview it is a label on `--accent-soft` with the symbol of its kind (a page, a triangle, a dashed square, a route), and it is a link like the others: it has the card, and the keyboard reaches it. A click shows the place in the pane that has the file. Without one, the file opens beside the note, or in its place where two panes do not fit. A place that the file does not have opens the start of the file, and a message says so. Only the YouTube player tells PRKS its time; for another site the row of the menu says that the link can be typed. A link to a time loads a Vimeo or Dailymotion player again at that time. The TED player takes no time, so a message names the time to go to. A new kind of source MUST use this label, this tool and this form of link, with its own symbol.

**Recordings.** The page of a sound file stands on `--surface` and has, from the top: one line with the date, the length, the format and the size; the answer to "May I quote this?" when the user wrote one; the sound shape; the controls; the marks; the transcript. Notes stand beside it or under it as beside a video.

- The sound shape is one row of lines, 3 px wide, that shows how loud each part is. The part already played is `--accent`, the rest is gray, and each mark is a line in `--warning` with a dot on top. It is the slider of the player: a click or a drag goes to that time, the arrow keys go 5 seconds, Page Up and Page Down 1 minute, Home and End to the ends, Space plays and pauses. Time goes from left to right in every language. A screen reader gets the loudest part and the quiet parts as a sentence, so nothing is only in the picture.
- The browser of the first Editor who opens the file draws the shape, and PRKS keeps it. A file over 200 MB waits for **Draw the sound shape**. Without a shape the line, the marks and the player work the same. While the length is not known yet, only Play moves the position, and a mark takes no typed time.
- When the sound was left out of the restored backup, a message in the place of the shape says so. Play is disabled; the marks, the transcripts and the notes stay and can be used.
- Controls: `−10 s`, Play or Pause (the one filled button), `+10 s`, the speed, **Add mark**, **Insert time 18:40**. Add mark keeps the moment at once and then asks for its name, so a slow name never loses the moment. **Insert time** is **Insert place** for this file.
- A mark is a row with its time, its name, Edit and Delete. The time is a button that plays from there. Edit takes a typed time or the present one. Delete needs no question: the row says what was deleted and offers Undo. A new mark that was not saved is a row too, with its time, Retry and Delete, until it is saved or taken away.
- **Transcript** comes from an SRT, VTT or text file that the user adds. Its list has its own scroll area, at most 30rem or 60% of the window, so a long interview does not push the page down. Each part has its time, a button that plays from there; a click on the words does the same, and the words can be selected. The part that is said now stands on `--surface-selected` with a line in `--border-strong`. The list follows the sound until the user scrolls that part out of sight. **Find in transcript…** shows only the parts that hold the words, marks them and counts them. With several transcripts, for example one for each language, a list of their names stands beside the heading. Add, Replace and Delete stand under the list; Delete offers Undo, as for a mark. A file that was not saved is a line of its own with its name, Retry and Discard. When the transcript that it should replace was changed or deleted elsewhere, **Add as another transcript** stands in place of Retry. A Reader sees no buttons for changes.
- The sound goes on while the user writes, changes the tab or looks at another page. When no pane shows the recording, one row above the page has Pause, the title as the way back, the time and a button that stops it. There is one sound at a time.

**Video files.** The page of an own video file has, from the top: the picture on black, at most 62% of the window high; the line of the player; one row with `−10 s`, Play or Pause (the one filled button), `+10 s`, the speed, **Subtitles in the video** and **Full screen**; one row with **Insert time 18:40**, **Insert picture**, **Add mark** and **Use as cover**; one line with the date, the length, the format and the size; the subtitles; the marks. Everything that this section does not name works as for a recording.

- The controls are the ones of PRKS and stand under the picture, never on it. They go to the full screen with it. A click on the picture plays and pauses. Space, the arrow keys (5 seconds), F for the full screen and C for the subtitles work on the picture and on its controls. The two buttons at the end are symbols with names; the pressed one stands on `--surface-selected`.
- A video plays only while a pane shows it. The place is remembered for each member, and the picture of that place shows at once.
- **Insert picture** puts the picture that shows now into the notes, under a link to its time, with the size rule of a pasted picture. **Use as cover** makes it the cover of the file. Before anybody chooses one, the browser of the first Editor who opens the file takes the picture at 3 seconds.
- **Subtitles** are the transcript of a video, with the same list, search and rules. They also show in the picture, in the look of the browser, until the user turns them off.
- When the browser cannot play the file, or plays only its sound, one sentence in `--text-danger` says so and names the way out (another browser, or an MP4 with H.264, made with HandBrake), beside **Download the video**. The controls stay in their place. Insert picture and Use as cover are disabled.

**E-books.** The page of an EPUB shows its text where a PDF would stand. PRKS draws the text itself; the shop or the fonts of the publisher have no part in it. A damaged part says so instead of other words. A chapter shows at most 256 MB of pictures; where one is left out, its description stands. One toolbar row has, from the left: Contents, Find in the book, and after a jump the way back; the title; Back, where the reader stands (`The Harbour · page 7`), Forward; Highlights, **Letters and page**, Download. In a narrow pane the title goes, and the place is short.

- **Contents**, **Find in the book** and **Highlights** open one panel on the left of the text. At 390 px it covers the text and closes after a choice. Contents marks the present chapter and has a field **Printed page** when the file has page numbers. When it has none, one quiet sentence says so. The hits stand in groups under their chapters.
- **Letters and page** has the letter size, letters with or without serifs, a short, medium or long line, the page colour of the PDF viewer, and **Moves by** scrolling or pages. The choice holds for all books on this device. The same words stay in place when the letters, the line or the window change.
- The text keeps the italics, headings, pictures, tables, notes and formulas of the book. It does not keep its colours, its fonts or its fixed positions.
- Marking words opens a menu at the words with the highlight colors of the PDF viewer, **Passage**, **Project** and Copy. A highlight opens the comment card of the PDF viewer. A Passage has a dotted line under it, as in a PDF. Highlights in the text, hits and Passages are never told apart by color alone: the list and the card name them. The highlights also stand in the list beside Details and in the tab Highlights of Search, with the chapter where a PDF has its page.
- Keys: the arrows, Space, Page Up, Page Down, Home and End move the text, Ctrl+F finds words, Alt+Left goes back after a jump. The place is kept for each member.
- A place is named by its printed page, else by its chapter, else as `Part 6`. It is never named by a number that changes with the letter size.
- A protected book and a damaged one each say so in one sentence in the place of the text, beside Download. The protected one names the app of the shop as the way to read it. PRKS offers no way around the protection.

**Text files.** A Markdown or plain text file opens in the reader of e-books, with the same toolbar, highlights, Passages, Find and **Letters and page**. Markdown shows as the preview of the notes does: headings, lists, tables, links, code and formulas; pictures from an address are not loaded. Its headings are the **Contents** and the place in the toolbar. A plain text keeps its line breaks, has no Contents, and shows numbers beside its lines, in `--book-quiet`; they are not part of the text, and **Line numbers** in Letters and page takes them away. The place and a Passage name the line (`line 120`). **Copy into a note** makes a Note of its own from the whole text, and a message links to it; the file stays as it is. A Reader does not have that button. PRKS does not edit the file. A long file is shown in parts; a table or a block of code that goes on in the next part shows its column names or its frame again. The text of a formula, for Find, highlights and Passages, is what was written between the `$` signs.

**More files.** The card **More files** in Details, after Linked Persons, lists what belongs to a source beside its main file: a supplement, slides, a table, a better scan. A row has the symbol of the kind, the name, and under it the kind and the size. The header has **Add**, and files can be dropped on the card. Without a file, one quiet sentence says what the card is for; a Reader does not see an empty card. An upload shows its own row with its progress; a refused one stays there with the reason, **Retry** and **Leave out**.

- A click opens a PDF, e-book, Markdown or text file, sound, video, picture, or CSV or TSV table in the place of the main file, with the notes beside it. A row above it has a button with the title of the source, which goes back, then the name of the file and **Download**. The place in the main file stays. The open file stands on `--surface-selected` in the card. Any other kind says `Download only`, and a click downloads it.
- The menu "…" of a row has **Download**, **Rename**, **Use as main file** and **Delete**. When somebody else gave the file another name while a new one was typed, the first Save tells that name and changes nothing; the second one replaces it. Use as main file asks first and says that highlights and Passages stay with the file on which they were made. The row of such a file gives their number, and a line above the open file says how to change them. An open PDF shows its newest saved highlights; when PRKS cannot get them, a line says so.
- A table is read only. Above it stand a filter and one line with the number of rows and columns, the separator and the encoding. A click on a column name sorts up, then down, then back to the order of the file. Numbers and dates sort as such, and empty cells stand last. The header stays in view. The arrow keys, Page Up, Page Down, Home and End move a selected cell, and its whole text stands under the table. A table with more than 200,000 rows, 1000 columns or 2 million cells is not shown: a message says so, and **Download** stays.
- **Insert place** writes a link to the open file, `[[work:W-…#file=AS-…|name]]`, with a paperclip in the rendered notes. The marks and the tools that belong to the main file, such as Insert time, are not on a further one. A further e-book or text is only read.
- A card or a row of a source in a list shows the source once, with a paperclip and the number of its further files. Deleting the source names these files.

**Pictures.** The page of a source made of pictures (photos of a letter, a scan, a map) has, from the top: one row of controls, the picture, and the row of pages. A panel with the regions and the transcription of the open page stands beside the picture, or below it in a pane of at most 640px. Notes stand beside it or under it as beside a PDF. When the connection ends while pictures are added, the page says that it does not know yet whether they are pages, and nothing else changes until **Retry** or the next connection tells.

- The picture stands on `--surface-muted` and shows as a whole first. It keeps its colors in the dark theme, because an original is evidence. The wheel, two fingers, the buttons, or plus and minus zoom; the zoom number shows the full size (100%) and the button beside it the whole picture again. The arrow keys move the picture, 0 shows the whole one, 1 the full size, Page Up and Page Down change the page. PRKS loads only the parts in view, so a very large scan opens as fast as a small one.
- Controls: zoom out, zoom in, the zoom number, the whole picture, turn left, turn right, **Add a place**, **Mark a region**, **Transcribe**, `Page 1 of 4` between two arrows, the button of the panel, and the "…" menu of the page: move it, **Download the original**, **Delete page**. When any picture of the file holds the place where it was taken, the menu says so in one line, and **Download without the place** stands first of the two; for a file with several pictures it is **Download the first picture without the place**. The menu also says when PRKS cannot tell, or when the picture is too long for such a copy. While PRKS checks, the menu says that, and **Download the original** waits. Turning is saved for everybody and never changes the original. In a pane of at most 640px the three words are symbols only. In one of at most 420px zoom out and zoom in go, because two fingers, the wheel and the keys do the same, and the row of pages goes while the panel is open.
- **Mark a region** opens a row above the picture: Rectangle or Free shape, one line that says what to do, and Cancel. The user drags over the part. With the keyboard, the arrow keys place a rectangle and move it, with Shift they change its size, Enter saves and Escape cancels; PRKS reads its place out. The mark is saved at once, and then its form asks for a comment and a color. A click on the picture selects a region and never makes one. While the user marks in a pane of at most 640px, the panel is hidden, so that the picture is as large as it can be.
- A region has a line in the dark ink of its color with a white edge, a light fill that leaves the writing readable, and its number in a filled circle. The selected one has a thicker line. The numbers of the others stay when one is deleted.
- The panel lists the regions of the page: number, comment, and the buttons Insert in notes, Edit and Delete. A click on a row shows the part in the picture. Below stands **Transcription of page N** with **Write the text** or **Edit the text**. The picture stays in view while the user writes. When somebody else saved another text meanwhile, PRKS shows both, and the user chooses. The panel is open when the file has a region or a text.
- **Add a place** marks a place on a map in the same way, with Point as the first shape: a click sets a pin, or the arrow keys do. The place is saved at once as "New place", and its form opens with that name selected. A place has a name, a note, a color and a number.
- A point is a pin in the dark ink of its color with a white edge and its number; the tip stands on the point. At the upper edge of the view, where a pin has no room, it hangs under its point. Pins less than 28px apart become one dark gray pin with their numbers (`1 · 2 · 3`, or `1 · 2 +5`), and so do a hanging pin and a standing one that would cover each other. A click on it zooms in until they part. Where they stay together at the largest zoom, each click selects the next one. The selected place always has its own pin.
- **Places on this map** stands in the panel above the regions and needs no look at the picture: number, name, note, and the links as a list. The selected place also has **Link a record** (a file, a person, a concept or a project), a button that removes each link, and **Same place on another map**, whose list names the map, the page and the number of each place. Places that are the same have one list of links, and each names the others: `Also on Map of the coast: Customs Tower`. After 20 of them, **Show 5 more maps** brings the rest. **Not the same place** parts them, and both keep the links.
- **On maps** on the page of a file, a person, a concept or a project lists the places that lead to it: a pin, the name of the place, its map with the page, and its note. The first 100 are shown, and **Load more** brings the next ones. A click opens the map at the place. The section is absent when there is none, and without a connection. When PRKS cannot read the places, a message with **Retry** stands in it, and what it showed stays.
- Search looks in the transcriptions, in the names and notes of places, and in the comments of regions. Its result says `In the transcription`, `Place: Customs Tower` or `Marked region: …`, and it opens the page with the words marked or the place selected.
- The row of pages shows a small copy and the number of each page; the open one stands on `--surface-selected` with a line in `--border-strong`. A page is moved by dragging it or with the menu; the row is one stop for Tab, and the arrow keys go from page to page. A dashed tile with a plus ends the row and adds pages. A drag never moves the page under the row.
- **Pages at a library (IIIF).** Under the controls, one line in `--text-secondary` names the library, its terms as a link, how many pages PRKS holds (`3 of 500 pages are saved in PRKS`, or `The pictures stay at the library`), how many pages have no picture that PRKS can show, when there are such pages, and **Open at the library**. The number of the page is followed by the name that the library gives it: `Page 7 of 500 · 4r`. The "…" menu starts with **Save this page in PRKS** when the terms of the source and of the page let everyone keep a copy, and has no download for a page that PRKS does not hold. The panel starts with **Search in the text of the library** when the library has one: a field, the places in the order of the library with their page and the words around them, and one line that says that the library sees the words. A click opens the page and draws a frame around the words, without a region. When the library does not send a picture, the message stands in place of the picture only: regions, transcription and notes stay readable and can be changed.
- **Tours.** The panel ends with **Tours**: the names with the number of steps, and **New tour**. An open tour has **Start** (primary), its steps with number, title, note and page, and **Add this view as a step**, which takes the page and the part that the picture shows and asks for a title and a note. A step can be moved up and down, edited (also with **Use the present view**) and deleted. A click on a step shows its view. Insert in notes puts a link to the tour into the notes.
- A running tour has a card under the picture, never over it: the name, `Step 2 of 4`, previous, **Next** (**Finish** at the last step) and end; then the title and the note. The card has one height for all steps, so the picture does not jump. The arrow keys left and right go from step to step and Escape ends the tour. So does another page that the user opens. In a pane of at most 640px the panel and the row of pages give their place to the picture. A step whose page was deleted keeps its text and says so.
- **Comparing.** **Compare with another picture** in the "…" menu asks for a file with pictures, or for another page of the same file, and the comparison takes the place of the picture; the notes stay beside it. **Slider** lays the second picture over the first one, with a line that is dragged or moved with the arrow keys. **Side by side** puts them in two halves, one above the other in a pane of at most 640px. Both move and zoom together. Each has its name on a label, with arrows for its pages. The second picture starts as large as it can be inside the first one. A picture that does not come leaves its message in its own part, and the other one stays in view. A link to a page or a region of the second file moves the second picture there; a link to the first file ends the comparison.
- **Align** is for two pictures that do not fit. Each picture then moves alone. The user clicks the same two points in both, which get the numbers 1 and 2; with the keyboard, the arrow keys move a picture under a cross and Enter sets the point. **Align** lays the points on each other: the second picture is moved, turned and scaled, never stretched. **Undo the alignment** goes back. PRKS does not keep an alignment after the comparison. Escape ends Align, and then the comparison. A Reader can compare, too.
- Delete page asks first, because it deletes the original. The last page cannot be deleted; the file can.
- The card of the file shows its first page. A Reader sees no control that changes something, but reads the regions and the transcriptions. Without a connection PRKS says that it could not get the picture, and gets it when the connection is back.

**Text of Live and the preview.** The Aa button opens one menu with Font (Inter, Serif, Mono), Size (Small, Normal, Large) and Line width (Full, 70 letters). The choice applies at once to Live and the preview of every note on the device and keeps the reading position. It changes neither Source, nor other Markdown in the app, nor paper. Serif and Mono are system fonts with the Latin and Cyrillic letters of Serbo-Croatian.

**Save as a document.** The tool with the arrow down opens one panel: Format (Word, LibreOffice, Markdown, each with one line that says what it keeps), Citation style, a box for the bibliography with the number of cited files, Cancel and Save. The style and the box show only when the note cites a file. The panel names the files whose citation has gaps, and the PDFs without printed page numbers, before the user saves; neither stops the save. Cancel and Save stay in view when the panel scrolls. A Reader has the tool too, because it changes nothing in PRKS. In the document, a link to a file, a highlight or a place is a citation in the chosen style, with the page or the time. In a heading it is the name that the note gives it, or else the title of the file. Every other link is its name as plain text.

The header of a Project has the same tool and the same panel for the whole Project, also for a Reader. The document keeps the order of the page: purpose, scope and description, then each question and open problem, then the records that belong to the Project only. A question is a heading, and a question below it is one level deeper. Under the heading stand its kind and state, its notes, its resolution and its evidence by role: files as citations, passages as quotes with their page, other records by name and type. A linked Note follows with its whole text under a heading of its own. Its headings go below that one. A Note that is linked twice has its text only at the first place.

### Print

Paper gets the content of the focused page and nothing of the app: no navigation, tabs, toolbars, buttons or fields. The content runs over as many sheets as it needs, in the light theme also when the app is dark. A Work prints its title, a source line (authors, year, where it was published) and its whole file notes, saved or not, without the PDF. An open dialog prints as it is on the screen.

A new control that is not a `button`, a form field, a `nav` or a `toolbar` MUST be added to the print rules in `style.css`.

### Note templates

An empty note, of a file or a free one, shows “Write here, or start with a template:” and one flat list under its first line. The list stands in the editor, so a click beside it types as before, and the first letter removes it. When the note is empty again, it comes back. Tab goes from the text to the list. The template that suits the document type is first; no other mark sets it apart. Chapter by chapter is offered only when the PDF has an outline; its headings link to their pages. The templates of the user follow. **My templates** opens their list in Settings.

The template tool of the toolbar, which is the first one to move into More tools, opens the same list for a note with text, with **Save this note as a template**. A template goes in as a block of its own at the cursor: after the line with the cursor, or in its place when that line is empty. It is one Undo step, and the cursor goes to the first place to write. A Reader sees neither the list nor the tool.

### Card of a link in a text

A link to a record inside rendered Markdown (`.wiki-link-internal`, `.wiki-link-unresolved`) has a card with a short look at the record (`LinkCard.vue`, Reka `Popover`, not modal). It is the second floating popover of the app; it uses the overlay tokens and no shadow.

- It opens 400ms after the mouse comes to rest on a link, with Space on a link in focus, and with a long press. Focus alone MUST NOT open it. A plain click or tap follows the link as before.
- The pointer can move into the card. It closes 250ms after the pointer left both, and with Escape, a click outside, Back or a navigation. Space moves the focus to the first button, and closing returns it to the link.
- It stands under the link, or above it when there is no room, and MUST NOT cover any line of the link.
- Content, from the top: kind and year, title, authors or dates, the first paragraph of the text, then status and counts as text. The cover of a PDF, as on its card in a list, stands at the start. A fact without a value has no line.
- Actions are two secondary buttons: **Open** and **Open beside**. The second one is missing where two panes do not fit.
- A link that leads nowhere says so in words and offers up to three similar names. A record that is not on this device says that too.

### Find in file notes

Tab and Shift+Tab leave the editor and never change the note. **One level deeper** and **One level back** move the selected list items, with the items under them, or the selected quotes. They are two tools in the toolbar, disabled where they can do nothing, and the keys Alt+Shift+→ and Alt+Shift+← (⌃⌘→ and ⌃⌘← on a Mac). Alt+Shift+Down and Up (⌃⌘ on a Mac) change the level of a heading, because Ctrl+H replaces. The Notes help, the tooltips and the list of keyboard shortcuts name these keys. A shortcut MUST NOT name a sign that a common keyboard layout does not have; where the place of a key counts, show the sign that the browser reports for it.

**Live, Source and Preview.** The editor of the notes has three modes. They are one framed group of three buttons at the start of the toolbar. The open mode has the `--surface-selected` fill, and the group never moves into More tools.

- **Live** is the default. The note is formatted while it is written. The marks of a bold word, a link or a code span stand there only while the caret is at it; the marks of a heading and a quote while the caret is in the line, and the fences of a code block while it is in the block. A selection shows marks only at its two ends, and nothing changes while the pointer is pressed. The mark of a list item takes the same room as its sign, so the words do not move.
- **Source** shows the Markdown with all marks.
- **Preview** is for reading. Ctrl/Cmd+P opens it and goes back to the mode before it.
- The device keeps the chosen mode for the next note. A device that kept Preview opens an empty note in Live, because it is opened to write. Find in note leaves Preview for a moment and does not change the choice.
- A mode MUST NOT change the note, its save state or Undo. Copied text is always Markdown.
- A click on a link in Live opens it, as in Preview, with the same card. To change the link, go to it with the arrow keys or click beside it. A click on a formula shows how it is written. A box ticks its task. Neither is a stop for Tab, which leaves the editor; the keyboard opens links in Preview.
- Pictures and formulas in a line show as in Preview. Tables, footnotes, formulas over several lines and links by reference stay as they are written.
- Live takes sizes, colors and signs from the preview, so a change of the mode changes the spaces between the blocks only.

Headings in Source stay close to the text: 20px for level 1, 17px for level 2, bold text for the rest. The Notes preview and the text of a Concept, Position or Argument share one style for rendered Markdown.

**Tasks, footnotes, formulas and marked words.** Rendered notes show `- [ ]` as a box, `[^1]` as a footnote, `$…$` and `$$…$$` as formulas and `==…==` as marked words. PRKS makes boxes, footnote buttons and formulas itself after the sanitizer; a note cannot bring its own form fields or ids.

- A box in the preview changes one line of the note, with undo, and the note saves as usual. The focus stays on the box. A Reader and paper see the same boxes, locked. A box is at least 24px on a touch screen. The text of a finished task is struck through and uses `--text-secondary`, so it stays readable.
- A footnote number and its way back are buttons. Each finds its pair in its own note, so the same note can be open in two panes.
- Marked words use `--note-mark`. Selection, search results and PDF highlights MUST NOT use it. The words that a search found use `--search-mark`.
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

### Pasting into File notes

- Text with a format becomes Markdown: headings, bold, italic, links, lists, quotes, code and plain tables. Nothing else is kept. Text without such a format is pasted as it is.
- A web address pasted over selected words makes a link of them. Without a selection the address is inserted.
- Ctrl/Cmd+Shift+V pastes plain text, and code always takes plain text.
- One Undo takes back the whole paste.
- A picture goes into the note when the clipboard has no text. Until it is saved, a small label "Saving the picture…" stands at its place, and the user can go on writing. The label is not part of the note.
- PRKS makes a picture smaller only above 16,777,216 pixels or 12,000 pixels on a side. A row above the editor then says "Made smaller: 8000 × 6000 → 4729 × 3547". The same row says why a picture was not saved, and it stays until it is closed or the next picture is pasted. When PRKS cannot read a format, the row names it and the way out.
- In rendered notes a picture is at most as wide as the text. A click, Enter or Space opens it large in a dialog, at most as wide as the dialog. When that makes it smaller, the button **Full size** shows it at its own size, and **Fit to width** goes back. A tall picture scrolls. A picture inside a link opens the link.

### File notes recovery

Browser recovery copies of file notes (#466) surface through two pieces, both inside the Work's Notes pane and both built from existing primitives:

- **Recovery notice** (`.editor-recovery-notice`): one compact row above the editor. `PrksInlineMessage` text plus a secondary `Review` button and a quiet `Hide` button. It counts unsaved drafts from other tabs or sessions, says how many are incomplete, and says when changes are waiting to sync. It never says “saved” and never shows the text of an editor that is still open elsewhere. Hiding it is per mount and never discards; it comes back on the next mount while drafts remain. It is hidden while the Notes pane is collapsed.
- **Not protected warning**: the same row in `--warning` tone, “Not protected if the browser closes: …”, naming why, when this tab cannot write its recovery copy (storage full or unavailable). The leave prompt stays active until the text reaches the server.
- **Review dialog** (`#editor-recovery-review-modal`, `.editor-recovery-review`): a standard modal (shared scrim, header close, Escape through the modal lifecycle). A single draft opens directly. For multiple drafts, the picker sits beside the details on desktop and above them on phones. Show the Work or Folder, time, origin, completeness, length, recovery reason, server state and pending sync. Put Copy beside the text. Offer Restore draft only when adoption is safe. Discard draft always requires confirmation with Cancel focused. If ownership is uncertain, warn that a tab could still be open and recheck ownership before deleting.

Compare replaces the picker with the read-only current note and editable “Text to keep”, starting with the recovered draft. Stack the fields on phones and keep the actions above the keyboard. Append current adds the current note to the working text without saving. Only a confirmed Replace note writes through the normal editor path. Once the text to keep has been edited, `Close`, `Back`, Escape and the backdrop ask before dropping it (`Discard text` / `Keep editing`), and a refused Replace keeps it while the draft can still be compared; when the refresh ends the comparison, a warning row keeps the edited text copyable until Review closes. If the editor itself goes away (browser Back, a route or pane change), a Review holding edited text stays open but disconnected: nothing in it can act, the edited text stays copyable, and closing still asks; any other Review closes with its editor. There is no “Save” action: restoring only puts text back in the editor, and the normal save path sends it.

Incomplete drafts are labelled “Incomplete” and offer only Copy and Discard. A stale action (another tab took the draft, or the note changed) is refused with an inline message and the dialog refreshes.

Work Reminders (#474) and Folder Reminders (#534) use the same notice and Review dialog, configured with the subject “Reminders”. The notice sits in the Reminders card between its heading and the field, with the same dense row and tones; Review names Reminders in its title and texts. Only one Review is open per page, whichever editor opened it.

**Settings → Diagnostics → Editor recovery drafts** (#466 slice 5, `.editor-recovery-diag`, Vue at `#prks-settings-recovery-root`) is its own section after the offline cache, separate from the unsynchronized-changes list and labelled as recovery copies kept on this device, not changes waiting to sync. It loads with the first activation of Diagnostics and on `Refresh drafts`. One dense flat row per draft (rules between rows, no cards): kind (File notes, Work Reminders, Folder Reminders) and a link to its Work or Folder by id, then last typed time, length, origin, complete or incomplete, what its save was doing, the revision it was typed on, and flags (`A newer version is already on the server`, `Its Work was deleted from this browser`, `Not changed for over 30 days`). Records PRKS cannot read and emergency copies outside recovery storage are rows too. Actions are small secondary `View text` (read-only textarea, first 200,000 characters), `Copy text`, `Download` (a `.txt` file), and quiet-danger `Discard draft` for a stored draft no editor holds. Discard uses the destructive confirm (Cancel focused); for an owner that could not be proven gone the message is the same as Review's. A draft open in an editor shows “It is open in an editor now. Continue there.” and no text or discard. Unreadable records and emergency copies are copy-only (`Copy raw data` for an unparsable emergency copy). Unavailable storage, refused local storage, and more than 256 MB in total each show a warning row; nothing is removed automatically. There is no Restore here: restoring stays in the editor's notice and Review.

Every question about unsaved text in a form has the title `Discard unsaved changes?`, then `Keep editing` and `Discard changes`. The message may name the text that goes. A form that saved and closes itself does not ask.

A destructive confirm, and the unsaved-change prompt, ignore the second click of a double-click on Delete, Discard and the scrim. The click that opens a confirm can repeat on the button that appears under it, and that repeat never answers it. Keyboard and a fresh single click answer as usual.

A confirm answers one question with Cancel and one action. A third choice (`alternativeLabel`) is allowed when the question has two useful answers, such as Open it or Create another for a name that a Position or an Argument already has. It is a secondary button between Cancel and the main action, and Escape and the scrim still mean Cancel.

Deleting a Folder (asked only with no files and no subfolders) says what goes with it: `This folder has no files or subfolders.`, then the Reminders line, then the tags line, then `This cannot be undone.` The reads are not atomic with sync, so the confirm gives what it saw and never says that something is absent. Reminders: `Its Reminders (N characters) will be permanently deleted.` when a fresh server read and the queue agree on one text (typed, queued or saved; a queued edit is cancelled, so the saved copy counts too), `Its Reminders will be permanently deleted.` when there is text but no single trusted copy, else `Any Reminders it has will be permanently deleted.` Tags: `Its tag will be removed from it.` or `Its N tags will be removed from it.` when a fresh server read shows tags and no tag change of the Folder is unsettled, else `Any tags will be removed from it.` It never calls the folder empty. If the user moves to another tab, or a confirm or prompt opens, before the read finishes, no confirm appears.

Deleting a Work (#533) uses the ordinary destructive confirm (`Delete file?`, `Delete file`, Cancel non-destructive). Its message names what goes, then says that it is final: `This deletes the PDF, its notes and its highlights. You cannot undo it.` It names the further files of the source, at most five. It gives the number of Passages when there are some, and says `any Passages` when they could not be counted. A file that is not a PDF names the file and its notes. Only when this browser keeps unsaved text of the notes, or cannot read whether it does, a third sentence says `Text of its notes that is not saved yet can be lost too.` It never says that the drafts are already removed: a delete that is only queued keeps them, and they stay reviewable if the delete fails.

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
- editor instances, dirty flags, draft buffers, file notes / private-note save state
- PDF, graph, playlist, right-panel, and focused-entity runtime
- pointer/drag state, ResizeObserver instances, effective constrained ratios, `narrowFallback`
- contextual Back/Forward history (each restored tab starts as `history = [route]`, `historyIndex = 0`)
- split-node runtime IDs (fresh IDs are assigned on rehydrate)

Startup restores before the first normal workspace mount: read + validate the snapshot atomically, build logical workspace state, reconcile the current URL, then mount only currently visible leaves. Restored parked tabs and hidden Secondary leaves stay state-only and must not fetch; warm runtime state is never restored. The current startup URL outranks a stale persisted Main route: keep a valid restored workspace where possible, but make Main represent the opened hash and never silently redirect back to the stored Main. `narrowFallback` is recomputed from the live viewport; a wide layout stored on a wide display remains logically intact when reopened narrow, and the preferred ratios return when the viewport is eligible again.

A corrupt, unknown-version, or contradictory snapshot is discarded (the invalid `localStorage` value is removed) and PRKS bootstraps from the current URL. localStorage unavailability, quota errors, and serialize failures leave the running workspace intact and must not break navigation. Restored titles render through existing safe text paths (`textContent`); mounted routes refresh metadata normally.

Workspace persistence is not an alternative store for file notes, private reminders, PDFs, or other feature data. Those keep their existing backend save paths.

**Named workspaces.** Each saved workspace is one IndexedDB record holding a name, a save time and one stored layout; `workspace-persistence.js` owns them too. Names are unique ignoring case. The **Saved workspaces** icon button in the workspace tab strip (beside Workspace overview) and the palette command **Saved workspaces** open the **Workspaces** dialog (`#workspaces-modal`, a `ModalHost` dialog): a name field with **Save workspace** (Enter saves), then the saved list. Each row is a button that opens the workspace: a plan of its panes, the name, and in words what the panes show, the number of other tabs and the save time. Under it (beside it above 560 px) stand small ghost **Update**, **Lock**, **Rename**, **Duplicate**, **Archive** and a quiet-danger **Delete**. Update is not offered for the open workspace, which is saved by itself, or for a locked one. Rename and Duplicate use the shared prompt; Update confirms with **Update workspace**; Delete confirms with **Delete workspace**; Archive does not confirm. An empty list shows the compact empty state. Typing a saved workspace's name in the palette offers it in a **Workspaces** section.

**Plan of a workspace.** `WorkspacePlan.vue` draws 84 × 48 px from the stored layout: each visible pane in its true proportions, with a sign for a file page, a video, notes, a graph, a list or another record. It is not a screenshot, and it is hidden from screen readers, because the words beside it say the same (“PDF, notes and graph · 2 other tabs”); they describe the button. Above four panes, or in a pane that is too small, the signs are left out. After a save the panes slide into place once (setting **Animations**); in the list they stand still.

**Back to the saved layout.** While a workspace is open its row says “Changes are saved while it is open.” Its record also keeps in `start` the layout of the last opening or naming. When the panes differ from it (places, order and sizes; titles and the focus do not count), the row has **Back to the saved layout**, which opens that layout in one step and saves it. Records deleted meanwhile are skipped and named, as in any opening. Opening, saving and Update start again from their layout.

**Lock.** A locked workspace (`locked: true`) opens the same way every time: “Locked: it opens the same way every time.” It stays the open workspace, also after a reload, but no change of the open layout is written to it, and Update refuses it with “That workspace is locked. Unlock it first.” Choosing it again, or Back to the saved layout, brings its layout back. Unlock saves the open layout and keeps the locked one as `start`. A copy is not locked.

The **active workspace** is the one last saved, updated or opened. Its row button carries `aria-current="true"` and an **Open now** prefix in the meta line, and the tab-strip button's label and title become "Saved workspaces (open: <name>)". Each debounced autosave that changes the stored layout also writes it into the active workspace and its save time, under the revision rule below. Opening the active workspace again changes nothing (unless it is locked) and says "Workspace “<name>” is already open." A switch unlinks the active workspace while the layout is replaced, so no intermediate state reaches either workspace; a cancelled or failed switch relinks the previous one only while it was not archived or deleted meanwhile. Deleting or archiving a workspace, or a missing value, unlinks it in every tab; a damaged value stays linked but is never overwritten. Restoring an archived workspace does not relink any tab: it stays unlinked until it is opened or saved again.

**Workspace storage and concurrency.** `workspace-persistence.js` keeps these rules:

- Named workspaces live in the IndexedDB database `prks-workspaces-v1:<scope>`. Store `records` holds `{id, record, writer, rev}`; store `obligations` holds a change a damaged record could not take. Every read, check and write runs in one readwrite transaction over all stores, so the writes of all pages are totally ordered. A transaction body starts before its transaction does: a check of page state or `localStorage` that the transaction depends on MUST follow its first request.
- Each record has a revision `rev` and a writer `{page, seq}`: the change its layout came from. Save and Update write a new writer and the next revision unconditionally. Rename, Archive, Restore and Lock keep both.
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
- `prks.workspace.active.v1:<scope>` holds `{id, layout, archives}`: the page's workspace, a tag of the autosave text written beside it, and its archive count. It is written only together with that autosave. Startup links the workspace only when the tag matches the restored autosave, the archive count is current, and the record holds the restored layout once the entries closed pages left are applied. A locked record is linked whatever layout was restored. So a layout another page wrote, or a fallback start, never autosaves into the workspace. A startup URL that changes Main is a change to the restored layout, and once linked it autosaves into the workspace like any navigation. The link is written only beside the page's own autosave; when another page wrote the autosave since, that page's pair stays.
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
| feature missing | used | the offline pill's look, one per feature, in the top bar for the whole visit: “Address not secure” (not a secure context; it stands for the service worker too), “Opens online only” (no service worker), “Edits cannot be saved” (no IndexedDB); the notices share one button that opens a popover with the full sentence of each, which is also its screen-reader text and the Settings → Diagnostics text; at least 44px tap area under `(any-pointer: coarse)` that overhangs the top bar padding, so the bar keeps its height; icon-only in a narrow main column (see Documented exceptions) (`.prks-feature-notice`, `docs/https.md` “Browser features”, gallery “Offline / PWA”) |
| queued | used | not styled like error; “N changes queued”, and the reason it waits: “Waiting to sync”, “Offline · saved locally” or “Signed out · saved locally” (`prksUnsentStatus`) |
| signed out | used | calm, not destructive; “Signed out” in the pill's look and a **Sign in** button in the top bar; in a main column under 720px only the button shows |
| syncing | used | “Checking…” / “Syncing…” |
| conflict | used | warning/danger with icon + “Conflict” |

**Reading room:** Sign-in (also **Set up with a code**) and first-run setup show a picture of a
shelf, a lamp and an open book beside the form (`features/reading-room/`, layout `.prks-front-page`).
A page of the book turns every 5.2 seconds, a book slides out and back every 10.4 seconds, the cup
steams and the lamp light changes a little. All parts end where they begin. With reduced animations
the picture stands still. The picture is left of the form. At 860px and below it is above the form and
takes only the height that the form leaves; below 7.5rem of height, or with an open keyboard, it is hidden.
The place of the picture is kept before the picture loads, so the form does not move. The picture
is hidden from assistive technology and comes after the form in the page. **Stop animations** is
below it and becomes “Animations are stopped.”, which takes the focus. The first sign-in is a page (`role="main"`), not a modal dialog, so a screen reader reaches that button. The dialog after a session end, an unreachable server and
a setup that cannot open PRKS, waits for a restart or has no working setup code have no reading room.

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
“Error”. The file notes and Reminders save lines repaint their message from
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
- The reading area of a Work has the same states in place of the PDF: no PDF yet (add one, drop one, or take one from Files for Processing), locked, damaged and not opened. File notes and Details stay usable beside them. When the web address of the Work is an item of an outside source, **Save a copy in PRKS** stands under the state, and under a player too. PRKS asks the source only after a press; then a box shows the title, version, rights and size, and one button saves the PDF. When only a person may download it, the box says so, links to the page and takes the PDF from the file picker or a drop. The Work keeps its notes, details and web address, and the PDF takes the place of the player. **Details → Saved from** names the source, the version, the rights and the date, and links to the item. A locked PDF asks for its password in the state; the password goes only to the PDF engine of that tab. A damaged PDF may have a third action, the download of the file as it is. `PrksPdfNotice` names a locked or damaged PDF before it is added.
- `PrksEmptyLibrary` is the state of every file list in a Library without files. A list that is empty for another reason uses its own short text.

A Details editor that waits for its data shows an empty status line of one row, and “Loading …” after 300 ms. It says “not available offline” only when PRKS cannot reach the server. A read that failed for another reason says that it could not be loaded and how to try again. An empty list (“No tags yet”) needs an answer from the server or this device.

`.prks-inline-message` remains valid for compact in-flow messages (form feedback, “not found”). Prefer `.prks-state` when the message *is* the page content. Tones: neutral (default), `--error` (danger text), and `--warning` (warning text) for a calm in-flow caution such as file notes “Not protected if the browser closes”. `PrksInlineMessage` exposes these as `tone`.

### Dialogs

One visual family: modal, confirm, destructive confirm, alert.

An alert that arrives while another confirmation, prompt or alert is open waits until that one closes, so typed text is never lost. Alerts that wait show one after another.

They share scrim, panel, header, body, actions, focus behavior, and spacing.

Do not maintain visually separate systems for normal modal, confirmation, unsaved confirmation, or feature-specific modal unless behavior truly differs.

All dialogs that make or link a record (New File, New Folder, New Playlist, New Person, New Group, Save View, Link Person to Work) have one layout: an icon, a title and a close button in the header, the fields in the body, and a footer with Cancel and one primary button at its right end. New Person has a second, ordinary button between them. The footer stays in view while the body scrolls. Record names are in Title Case in titles and buttons: New Folder, Create Folder. A field that must have a value has the `Required` marker; a field without it is optional and its label does not say so. Leave the form pane unclipped so the padded dialog can scroll and the full focus ring stays visible. Close, Cancel and Create have at least 44 px touch targets.

A Project, Concept, Position, Argument or Stance needs only its name, so it is made from a text prompt with the same parts: a close button, a visible label with the `Required` marker, Cancel and Create at the right end. An empty name stays in the prompt with `Name is required.`, and typed text is never dropped without a question.

**After a create**, the new record opens. New Person is the exception: **Create** adds the person and stays on the page, and **Create & open** is the primary button. An Argument or a Stance opens in its edit form with the caret in Main text, because a name alone says nothing. Cancel there closes the form and keeps the record. Start each fresh opening at the top with the first field in view. Keep the scroll position when returning to a covered draft. Keep parent selection instructions beside the picker. In New Person both date fields refer to the same visible format hint.

**New Person** asks for one name. Under the field PRKS says how it reads the name (`Read as First: Ada · Last: Example`), with **Swap** and **Edit parts** for a wrong guess. A comma puts the last name first, a small particle such as `de` starts the last name, and one word alone is a last name. The dialog is 560 px wide and its essentials fit one screen without scrolling: the portrait box, the name, a row for each of up to three people with a similar name, the open file, and the closed **More fields**.

- A similar name shows an amber row, `Did you mean Ada Example?`, with roles, the number of files and **Use existing**. It links that person to the open file, or opens the person when no file is linked. Creating asks once more only for a person with exactly the same name.
- With a Work open, **Link to the open file** is on. A segmented control sets the role: Author, Editor, Translator or Mentioned. The person and the link are saved together. The Work stays in its tab; the person opens in a new one.
- **More fields** holds aliases, About, dates, the image URL and the links. Closed, it names them, or shows `N set` once the user filled one. Aliases that PRKS suggests do not count.

**The portrait box** is one dashed square that takes a chosen, dropped or pasted picture. It shows a preview with **Replace** and **Remove**; in New Person a press on the picture replaces it. Save sends the picture. An image URL is the other way to give a portrait, and the later choice takes the place of the earlier one. Without a connection the box is off and says that it needs one. On the page of a person without a portrait, an editor sees the box in the place of the picture with **Add portrait**, which opens the profile editor there; a Reader sees no box.

**File and person merge previews** replace the picker after selection. Show the record to keep first, followed by the record that will be removed. **Change target** returns focus to search and clears decisions for the previous pair. Two files are told apart by what they hold: the result list and both sides of the preview show a small picture, people, year, type, the date added, the folder, and the pages, words of notes, highlights and tags. The open file has the badge `This file`. The ID is behind **Details**. **Swap** exchanges Keep and Remove and clears the decisions. When the file to remove has more notes and highlights, a message suggests Swap; PRKS never swaps by itself. Keep the final action reachable while reading. File differences require explicit answers. Show the completed count and let **Next choice** focus the first unanswered field without making a selection. In a person merge the preview determines which values are discarded. Present them alongside the kept values as read-only text.

**Profile template** opens on the editable JSON. Keep the field guide one tap away and preserve edits while switching views. Scroll long content inside each view so the controls stay within reach. Label both copy actions explicitly. Apply fills the profile editor for review. Only Save there writes the changes.

**Link Person to Work** opens with focus on the missing choice. A profile supplies the person, so start in File. Otherwise start in Person. Keep both result lists closed until the user interacts. Show all eight roles as labeled buttons, in two columns on small phones. After a person is selected, offer their aliases and a tappable row for entering a different name on this file. Clear that credit when the person changes.

Outside a modal, Escape in the Files for Processing search field clears the query first. Escape with an empty field or elsewhere in the finder closes it and restores focus to the opener.

Escape uses that same lifecycle, not a per-modal key handler. The topmost layer wins: an open confirmation or unsaved-change prompt consumes Escape and leaves the underlying modal open. Inside a modal, an open doc-type menu, New File result list or New File `Name on file` panel is its own layer (closing the panel returns focus to its row's `Name on file` button). A pristine modal closes. A create dialog, the Saved View editor or Link Person to Work with changed fields asks before anything is discarded. Backdrop and the header close control use the same `requestModalClose` policy. After the modal closes, focus returns to the control that opened it when that control is still in the document. Opening New Person for a create starts from a blank form; editing an existing person still loads that person's profile in the right panel. New Folder and New Group start blank too: closing either dialog drops its draft, and an opener that means to prefill it (a typed Folder Library query, a Work's folder picker) writes the prefill as it opens. New Folder, New Person, New Group and New Playlist move focus to their first field, the name, when they open. Enter in the name field (Folder Title, Person Name, Group Name, Playlist Title) presses Save, and Ctrl/Cmd+Enter anywhere in the dialog does too. In New Person, Enter creates and Ctrl/Cmd+Enter creates and opens; Enter in a textarea is a new line. The New Folder and New Group parent pickers use the shared combobox keyboard model ([Comboboxes](docs/ui/adding-files.md#new-file--work-creation)). Text typed there but never picked is a query, not a parent: leaving a field that held no parent, or saving, shows `Pick a parent folder from the list, or clear this field.` (or `…parent group…`) inline and focuses the picker. A new parent group is an explicit `Create group "…"` row. Saving New Folder opens the new folder in the tab that saved it, as New Group, New Person and New File open what they create; saved from the Folder Library root it stays on the library, and a folder made from a Work's folder picker is attached to that Work instead. A multi-line text prompt (a list of aliases) follows the unsaved-change policy: Escape, the scrim and Cancel ask before they drop changed text, and Ctrl/Cmd+Enter saves.

Destructive action uses the danger visual treatment, not ordinary accent primary.

Close controls are `.prks-icon-btn`.

### Settings

Settings is task-grouped, not one long scrolling page. `#settings-modal` keeps the fixed header and is the shell for open, close, Escape, and focus return through the shared modal host. The Vue settings surface mounted at `#prks-settings-root` shows a quiet vertical category nav and one scrollable content pane. The nav has three groups, each a `role="tablist"` named by its visible heading: **You** (General, Account, Reading & layout, Export), **Library** (Members, Players, Backup, Storage) and **Technical** (Maintenance, Diagnostics, Deployment). The window has one height for every category, so it never moves or changes size when the category changes; a long category scrolls inside the pane. At phone width the window fills the screen. Inactive panels stay in the DOM as `hidden` + `inert` — never removed/recreated — so operations (an in-flight backup, a chosen restore file, a running maintenance action) and unsaved control state survive switching categories. `activateSettingsCategory(categoryId, options)` (`src/features/settings/navigation.ts`) is the single helper, owned by that Vue surface, that shows/hides panels, updates `aria-selected`/`tabindex`, and drives any category-specific lazy behavior; no per-category logic is scattered across separate click handlers. Category nav supports Arrow Up/Down/Left/Right, Home, and End across all groups with selection-follows-focus.

**Settings shows what the role can use.** A Reader has no Maintenance; a Reader and an Editor have no Members, Backup, Storage or Deployment. Find a setting returns only results from the shown categories. In the categories that every role has, a setting for the whole Library stays readable but not editable for a member who is not an owner, with "Only an owner of this Library can change this.", and owner-only actions and measurements are not shown. The role is read at each opening; when it cannot be read, nothing is hidden and the server still refuses.

**Players from other sites** is the category Players, and every role sees it. One row for each site: its name, its host and a switch. A site that the Owner added has × at the end of its row; the place of the × stays free in the other rows, so all switches stand in one column. Under the list, **Add a site** has one field for the address of any video of that site and **Check**. What PRKS found stands under it as a working player with one question, **Allow <host>** and **Cancel**: a site is never allowed before its test was shown. A site that gives no player, or forbids other pages to show it, is named with what still works: the address can be kept in New File, and it opens in a new tab. A site in a private network needs a box of its own, for that one host. Removing a site asks first and says that its videos become links. **Load a player only after I press Play** is a choice of this device; without it every player loads at once. A Reader and an Editor see the list with On or Off as a word and without the form.

**General is the default and stays calm.** It only shows Appearance (theme), Language, Annotation author, and Show help hints — no backup, maintenance, or diagnostics language anywhere in it. Theme and language use normal segmented buttons with visible labels and 44 px minimum height. Show a native language list when there are more than four choices including System default. A language search focuses the active choice without changing it. Annotation author saves in order, shows progress directly below the field and keeps a failed draft available for Retry.

**Account** holds Change password: current password, new password (with the policy as help text) and the new password again, each a `type="password"` field with its `autocomplete` token, and one primary **Change password** button. A refusal shows on its field; success shows an inline status that other browsers and devices were signed out. Passwords are cleared after every answer and when Settings closes. The first activation reads `GET /api/session` for the sign-in mode; in `loopback-owner` mode the panel says there is no password to change and shows no form. Under it, in session mode only, **Signed-in sessions** starts with one line that names the device mode this account chose at sign-in (trusted or shared, #1784). On a trusted device it has a secondary **Sign out of this browser** button and a quiet-danger **Sign out and remove this account's data** button. On a shared device, or while the mode is not known, it has only the quiet-danger button, named **Sign out of this browser**: it removes the account's data, and it signs out at once when nothing is unsent and no workspace is saved; with unsent work or a saved workspace, or either one it could not count, it asks as below with a sentence that this is a shared device. The sidebar's sign-out on a shared device opens Settings on Account and starts that sign-out. Then come the user's live sessions as rows: the device in semibold (the user's own name for it, else "Chrome on Linux", else "Unknown device") with a neutral "This browser" badge on the current row, then the browser and system when the device has a name, "Trusted device" or "Shared device", and the times (signed in, last used, ends at the latest). A compact pencil **Rename** swaps the row's text for a Device name field with help text, primary **Save** and ghost **Cancel**; an empty name removes the name. Each other row has a secondary **Sign out** button; below the rows one Current password field and **Sign out all other sessions** apply to other sessions. Choosing one session before entering the password scopes the form to that session until Cancel or completion. **Sign out and remove this account's data** first reads what this browser holds that the server does not have: queued changes not acknowledged yet, changes kept for review after a Library restore, editor recovery copies, and saved workspaces. It then asks inside the section (no modal over Settings): a sentence that names what is removed (the offline copy, cached PDFs, saved layouts and recovery copies), one line each for the unsent changes and recovery copies with their counts, a line when either could not be read (a known count still shows), and, when either is above zero or unknown, the sentence that removing deletes them. Then a line with the count of saved workspaces, which the server has no copy of (or a line that they could not be read), and the sentence that removing deletes them. The danger button is **Remove data and sign out**, **Delete unsent work and sign out** when unsent work exists or is unknown, or **Delete saved workspaces and sign out** when only saved workspaces exist or are unknown; then a secondary **Review in Diagnostics** (opens the Diagnostics category, where each item can be copied or downloaded) and Cancel. The question itself takes focus, never its danger button, and stays in view while the sections above it load; Enter on it confirms nothing. Confirming signs out like **Sign out of this browser** (every tab may refuse first). Once every tab agreed to leave, it reads the unsent work again: work that was not shown (also work that could not be read before and is readable now, a shown change or recovery copy whose content changed since, and a workspace saved, updated or renamed since) keeps everything, shows a warning with the new counts, and the user confirms again. A page whose account is no longer the one signed in removes nothing and says so. Then it removes every store of the account from this browser and reloads to the sign-in page. When a store stays, the page stays signed out and shows an inline error that PRKS could not remove all of the account's data (another tab may keep it open), with a primary **Continue to sign in**. The list is read on every activation (`GET /api/account/sessions`) and again after each answer.

Above the sessions, in session mode only, **Passkeys** lists the account's passkeys as rows (name, added, last used) with a compact secondary pencil **Rename** and a compact quiet-danger trash **Remove** (each named in its tooltip and accessible name). Rename swaps the row for a Name field with primary **Save** and ghost **Cancel**. Remove asks first inside the row (a sentence that names the effect, a danger **Remove**, and Cancel). The last passkey's Remove is disabled, with a hint to add another first. Below the rows, an optional New passkey name field and a secondary **Add passkey** button ask the browser for a new passkey. **Recovery codes** below says how many unused codes are left and has a secondary **Make new recovery codes**, which asks first (danger **Make new recovery codes** and Cancel, with the sentence that earlier codes stop working). The new codes show once, as a `.prks-recovery-codes` list with **Copy**, **Download**, **Print** and **I saved them**; closing Settings removes them. Adding or removing a passkey and new codes need a recent passkey: when the server asks for one, Settings asks the browser for a passkey and then sends the action again. The same step-up runs before Members changes, a backup download and a restore. A cancelled passkey, a refusal or an authenticator that already holds one of the account's passkeys shows an inline error, and nothing changes.

At the top of the Account panel's session-mode sections, **Security notices** lists what happened to the account since the user last dismissed it, one line per kind with its count and its last time: failed sign-ins, sign-ins with the right password and no second step, sign-ins from a new browser, and changes to the password, passkeys and recovery codes. Under the lines, a hint says what to do if one was not the user, and a secondary **Dismiss notices** removes the lines read. With no notice the section says "No security notices." A failed read shows an inline error with **Try again**; a failed dismissal keeps the lines and shows an inline error.

**Members** (`Library-wide` badge) lists the Library's members as rows: name and login, badges (You, Disabled), a note while a one-time code is outstanding, a role button, then secondary **Reset password** (or **New setup code** while the account has no password) and **Sessions**, and quiet-danger **Disable** (or secondary **Enable**), each with a visible label, and a compact quiet-danger trash **Remove** (name in the tooltip and accessible name). The owner's own row has only the role button. It opens three choices with Apply role and Cancel. Choosing a role never submits it. Add member uses the same choices. Disable and Remove ask first inside the row (a sentence that names the effect, a danger button with the action name, and Cancel); there is no modal over Settings. A code shows inside its member's row, in monospace with the expiry and the instruction to give it to the person. **Copy code** copies the code; **Copy with instructions** copies the address of this PRKS, the login, the code, its expiry and the steps. Each code stays until **Hide code** or until Settings closes, also when another member gets a code, and it is never stored. Closing Settings with a code that was not copied asks first and names the members. **Sessions** opens the member's live sessions in this Library as rows with the same device text (never the member's own name for a device) and **Sign out**, and one Current password field (the owner's) with **Sign out all sessions of** the member, like the Account sessions list. That password clears when Settings closes. **Add a member** below the list has Login, Display name and Role and one primary **Add member** button; the new account's code then shows in its row. A refusal (last owner, login taken, shared account) shows the server's reason as an inline error. Opening Settings does not fetch it: each activation reads `GET /api/members`, and every change reads it again. The sign-in dialog stands on an opaque `--surface-muted` page, because the reads of the page behind it fail while nobody is signed in; the address in the browser stays and opens after sign-in. The dialog opens only when a page starts signed out: a session that ends while a page is open leaves that page and its unsaved text as they are. The dialog has a ghost **Set up with a code** button that swaps the form for Code, New password, New password again, **Set up** and **Back to sign in**. Back clears the password fields and keeps the code. When the account has no passkey yet, **Set up** also asks the browser to create one; success then shows the ten recovery codes once, as a monospace list with **Copy**, **Download**, **Print** and **I saved them**, and returns to the sign-in form with a status line. Under the password, a native checkbox **Trusted device** (off by default) has help text: it keeps the account's offline copy after sign-out and opens it without a connection, and it stays off on a shared or public computer. The choice is recorded for the account that signs in, whatever step finishes the sign-in, as soon as the sign-in succeeds: also before security notices are dismissed. After the right password, the dialog asks for the passkey (**Use passkey**, with ghost **Use a recovery code**, which shows one Recovery code field, and **Back to sign in**). A cancelled passkey or a browser error keeps the step open with an inline error, because nothing reached the server. A server refusal (wrong passkey or recovery code, expired sign-in) ends the waiting sign-in, so the dialog returns to the password form with the reason. When the account has security notices from before this sign-in, the dialog shows them after the second step, before the Library opens: a "Recent security notices" heading (focused), one line per notice, the same hint as Settings, and a primary **Continue**, which dismisses them and opens the Library. When the setup page closed before the owner's passkey was made, the dialog opens on the code form, filled in, with text for the owner: the fields are **Your password** and **Your password again**, the hint says why the password is asked for, and the button is **Create passkey**.

**First-run setup** (`frontend/setup.html`, `frontend-app/src/features/setup/`) is one flat panel beside the reading room, with five steps: Setup token, Owner and Library, Review, Passkey, Recovery codes. Under “Step 1 of 5” an ordered list names all steps from the start; the current one is semibold in `--text-primary` with `aria-current="step"`. Each step has one primary button, and focus moves to its heading. **Create Library** on Review writes everything. The Passkey step does not ask for the password again. A cancelled passkey or a refusal shows an inline error and keeps the step open. Recovery codes use the same list and save buttons as Settings, and **I saved them** opens the sign-in page.

In Signed-in sessions, Passkeys, Recovery codes and Members, Escape closes an open inline confirmation, rename, chosen session or role choice and returns focus to its opener. The next Escape closes Settings. While that panel is saving, Escape does nothing.

**Settings switches** in General, Reading & layout and Export use one native button with `role="switch"` per setting. The entire row is clickable and at least 44 px high. Use the visible label as the accessible name, keep any explanation as a separate description, and align the switch track at the end. Keyboard search focuses the switch without toggling it. Help and reading options have a leading icon and a visible label.

**Reading & layout** groups the three device-local layout toggles (Force mobile layout, File notes beside PDF when narrow, Remember PDF page and zoom per file) with a panel-level "Stored on this device" note. The narrow-notes toggle applies only to narrow **stacked** containers (and Force mobile layout); tiled panes always keep Notes as a drawer. The control itself is never disabled. **Note templates** follows: one switch for the templates of PRKS, stored on this device, and the user's own templates with Edit, Delete and New template. These belong to the account. **Highlight colors** and **Dictionaries** belong to the Library. A row of Dictionaries has the language, what it is for, the size of the download and the space it takes in PRKS before anything is downloaded, and one button: Download, Cancel with a progress bar, Try again with the reason of the failure, or a quiet-danger trash. Only an owner has the buttons. The last line links the source and its licence.

**Export** keeps .csl import beside expandable CSL help. Reload styles retries only a failed list read, independently of any unconfirmed import. Reset sits beside the BibTeX/BibLaTeX field count. Two fields fit per row on phones and three from 800 px. Below 300 px the fields stack. Labels wrap inside their own buttons. A failed read offers Retry in place and hides the unconfirmed switches. Save feedback sits above the fields. A compact "N of M fields included" summary sits above the toggle grid and is derived from the existing toggle `aria-checked` state — it is not a second source of truth. A **Metadata lookup** section below it names the service each Look up button asks (Crossref for a DOI, Open Library for an ISBN) and says the request goes from the server, once per click.

**Backup** separates "Create backup" from "Restore backup" with headings and a rule. A hint above **Download backup** names when and by whom the last backup was made, or "No backup yet." The file is named after the Library and the local date and time. When the Library has recordings or own video files, a switch **Leave out recordings and videos** stands above the button, off by default, with their number and size. The line about the last backup then says how many of them that one is without. Where such a verified backup is shown (after Verify and in the "Replace library?" dialog) a warning gives their number, and **Show which entries** lists them. The message of a finished backup and the one after a restore give the number, and the latter sends to Storage in Settings, which lists what the server does not have; a backup is never shown as complete when it is not. The separate "Replace library?" dialog shows the library now (counts and last change) and the backup (counts and date) one under the other, and a warning always says that everything changed after the backup is lost, and names the records it has fewer. **Download a backup of the library as it is now** stands under them, with the same progress as in the panel; it always holds the recordings and videos. RESTORE can be typed only after both are shown; a library that cannot be read gives an inline error with **Try again**. After the restore the page reloads and an alert dialog, "Library restored", names the date and the contents of the backup until the person closes it. A failed restore says that the library was not changed; a restore with no answer says that the outcome is not known. Choose file and Verify share a row. Verification requires a selection. The full filename wraps below the actions, and clearing the selection also clears the verified summary and returns focus to Choose file. **Look inside** opens "Bring back from this backup" for the verified file: a search field with focus, **Missing** and **Everything** with their counts, and a list of rows with the kind icon, the title, the kind and the date of the last change. Only a missing entry has a checkbox; **Everything** also names the state of each entry. A line under the list says how many entries of each kind come back and which entries they link to come with them. **Bring back** adds them all or none, never changes an entry of the library, and asks for no typed word. The result shows in the dialog, the list is read again, and open pages show the entries without a reload.

**Maintenance** groups PDF text index rebuild and PDF linearization behind a short "these tools are normally unnecessary" intro and ordinary secondary-button styling — no danger treatment, no additional maintenance tools beyond what already existed. Actions sit beside their descriptions and stack below them at narrow widths. Rebuild index reports whether background work was queued or was already pending. Placeholder counters are never presented as completed work. While the server cannot rewrite existing PDFs, linearization shows the reason instead of a button. A refusal because of the role says that an Editor or an owner can do this.

**Diagnostics** holds all performance instrumentation (summary, route table, spans, thumbnail metrics, client request coordinator, Refresh/Reset/Copy). Refresh, Copy report and Reset precede the measurements. The first five routes appear initially, with an option to show all. Copy always includes the full report. In narrow panels the route spans the full row above localized measurement labels with timing units in milliseconds. If the initial read fails, Refresh becomes Retry, Copy report stays disabled and Reset remains available. The server measurements are owner only: another member does not see this section. The performance block is the existing Vue surface rendered inside `#prks-settings-perf-root`. Opening Settings does not fetch it. The first activation of the Diagnostics category starts one query for `GET /api/diagnostics/performance` (retryable failures can cause additional requests); switching away and back reuses the TanStack Query snapshot without an automatic re-fetch; Refresh invalidates that query and fetches again. Reset clears the in-process window and then invalidates the same query. The offline-cache section in this category is a separate read, and so is the editor recovery drafts section after it (see file notes recovery). A small **About PRKS** legal-notice section follows diagnostics, with no additional category tab: it identifies PRKS-authored code and documentation as AGPL-3.0-only and notes that third-party components retain their own licenses. It includes the no-warranty notice and links to the upstream source, license text and third-party notices. Modified deployments must point users to their matching Corresponding Source; the default link identifies only the upstream project.

**Storage** is read-only (#720): where the Library's files are, under a `Whole installation` scope badge. Two rows under one heading, as storage-architecture §9.2 describes: **Library files** (the resolved path in monospace, the configured spelling when it differs, free space of total, and the source: `Set by the environment`, `Set on the command line`, `Set in the bootstrap file` or `Default location`) and **Library database** (`PostgreSQL · host:port/name`, "Managed by your deployment"). **Space by kind of file** gives the number and the size of the PDFs, e-books, texts, videos, sound files, pictures, other files, and photos of people and previews, their sum, and under it the ten **Largest files**: each title is a link to its file, and one that waits in Files for Processing links to that page. After a restore from a backup without recordings and videos, **Not in the restored backup** lists the entries whose file is not on the server. It reads `GET /api/storage-use` (owner only) with each read of the status, and a failure says so in its own section. A **Files** list gives counts only, never names: files the Library names, missing from the folder, waiting for cleanup, unused files waiting for cleanup, kept by a restore. A **Folder** list, closed behind a **Details** disclosure, gives the storage ID, layout version, storage move state, filesystem type, local or network disk, case and Unicode name rules (measured, or `Not measured`) and directory sync. Missing files and a network filesystem each show a warning above the locations. File counts align at the end of each row even on phones. There is no Save, no path field and no "change folder" control: the folder is paired with the database, so a short note says a different folder means a new installation and a Library restore. "Open folder" and "Move library…" are not shown (desktop packaging #46, storage moves #721). Opening Settings does not fetch it: the first activation reads `GET /api/storage-status` (owner only, `no-store`), each reopening reads it again, and `Check again` re-reads it. A failed read shows an inline error with Try again.

**Deployment** is read-only: the deployment settings this PRKS was started with (environment, Compose `.env`, secret files), each with its key, its effective value, `Default` or `Set`, and a one-line summary, under a `Whole installation` scope badge. Secrets and host paths show only that they are set. It has no Save button and no editable control; a short note says these are changed on the host, need a restart, and can be checked first with `python prks_app.py config check`. Opening Settings does not fetch it: the first activation of the category reads `GET /api/deployment-settings` (owner only), and each later reopening reads it again, because the host may have restarted PRKS with new values. A failed read shows an inline error with Try again. All and Set buttons filter the loaded rows by source. Refresh checks the current values without leaving Settings. After a successful read, an **API reference** section links to `/api/docs` (new tab, owner only): Swagger UI over `/api/openapi.json`, served from `frontend/vendor/swagger-ui/` under the same CSP. Try it out sends only GET and HEAD.

**Storage-scope badges** (`Library-wide` / `This device`) sit next to Annotation author, BibTeX export fields, Appearance, Language, and Show help hints so persistence scope is scannable without a paragraph per row. `Library-wide` means stored server-side in the PRKS library, not cloud sync. Backup, Maintenance, and Diagnostics are actions, not persisted preferences, and carry no scope badge; Storage and Deployment carry `Whole installation`, because their values belong to the host, not the Library.

**Category selection is presentation state only**, not a setting: it lives in an in-memory module variable, defaults to General on page load, and may remember the last-viewed category for the remainder of that page session. It is never written to `localStorage`, `/api/settings`, or a URL hash — Settings stays a modal with no `#/settings/...` routes. Closing Settings restores focus to whatever launched it (icon button or command palette), never to the last category tab.

At narrow modal widths the vertical nav becomes a single-line horizontally scrollable strip, with each group heading before its categories, instead of squeezing panel content; the active category auto-scrolls into view and stays visually obvious.

### Application shell

The shell is one visual system, not three.

**Sidebar:** 250px desktop baseline, flat surface, 1px separator, compact navigation, Lucide icons. Selected, hover, disclosure, nested indentation, and section spacing are shared. All rows have one height, one left edge for icons and labels, and one column for chevrons.

**Navigation surface:** the sidebar, its rail, the phone bar and the More drawer share one dark surface in both themes. `#sidebar` and `.prks-quick-nav` give the shared text, border, state and focus tokens their `--nav-*` values, so a component inside them needs no colours of its own. The current destination has the selected surface and a semibold label, not accent-colored text alone and not a persistent purple edge.

**Groups:** every destination is in one of three named groups. **Now** holds Recent, Progress and Files for Processing. **Research** holds Projects, Concepts, Positions, Arguments & Stances and Graph. **Library** holds Folders, Notes, People, Playlists, Tags, Publishers, File Types and Saved Views. Only the People roles and the Progress states are behind a disclosure. All rows fit a 1440 × 900 window while both are closed. The rail shows some of the destinations in the same order and with the same names. Its names do not break inside a word. The number of waiting files is in the name of Files for Processing for screen readers, as “Files for Processing, 2 waiting”. The rail and the icons beside a split show it at the corner of the symbol, in the text colour of the navigation. Zero shows no badge. Search or jump lists all of them in these groups before the user types.

**Pinned places:** a pin beside the title of a folder, Project, Saved View, person, playlist or file puts it in **Pinned**, the first group of the sidebar and of More. The group is there only when something is pinned. A row has the symbol of its kind, or the own color and symbol of a folder or Research Project, and one line of its name; the whole name is in the tooltip. After eight rows the group scrolls, so the other groups stay in reach. Beside a split, the icons show their symbols. The rail shows the first four, in a window that is at least 1000px high; the section of the open page stays its current destination. A drag changes the order, and a thin line shows where the row goes. The “…” of a row has Open in a new tab, Move up, Move down and Unpin; the right button and Shift+F10 open the same menu. A pinned place that is open is the one current destination. A filled pin on the selected surface says that the page is pinned. Pins belong to the user, also to a Reader.

**Current destination:** a Work has no entry of its own. The navigation marks the page that its contextual Back leads to: Recent, File Types, a Progress state, Folders. It marks nothing for a Work opened from Search, from another Work, or from an address.

**Folder location band:** where the folder tree has no room, a folder page starts with its **Location**. The path shows the parent and the current folder in full, on more lines when needed. Longer paths shorten the names above the parent, with an ellipsis and the full name as tooltip. **At this level** lists at most three sibling folders as the rows of the folder tree, and one button opens **Browse hierarchy** for the others. The subfolders are listed by the page itself, not a second time in the band.

**Files dragged to a folder:** a file card can be dragged with the mouse to a folder in the tree, also in another pane. A selected card takes all selected files along. The label at the pointer names the file, or the number of files, and **Move to** with the folder, or why the folder does not take them. The row under the pointer is marked over its full width in neutral gray, with a dark line at its start and a folder-plus icon. Accent marks only the open folder. A closed folder opens after 600 ms under the pointer, and the tree scrolls near its edges. After the drop the usual message offers Undo. Dragging is a shortcut only: every move is also in **Select**, **Folder** and in the Details of the file.

**Sidebar disclosure (People/Progress):** tri-state per family — `unset` (no explicit choice), `expanded`, or `collapsed` — stored under `prks.nav.<family>Expanded` (`"1"`/`"0"`; missing key is `unset`). An explicit user choice always wins over the active route. Only while `unset` may entering a route inside that family (e.g. `#/people/role/Reviewer`) auto-expand it. Pressing the disclosure toggle always visibly flips the family — there is no "forced open" case that silently reopens it. A family whose active route it contains, but which is collapsed, still gets a restrained `nav-disclosure--contains-current` indicator (accent label/icon) distinct from the `.active`/`aria-current="page"` treatment reserved for the actual destination link. People keeps a real `#/people` link plus a separate small chevron toggle, since it has a real landing page; Progress has no landing page, so its whole row is one native `<button>` (icon + label + chevron) — not a link, and not a `<span>` wearing a click handler.

**Account menu:** a ghost icon button (Lucide `user`, accessible name "Account") before Settings in the sidebar header, shown only for a password sign-in (`prksBrowserScope.authMode() === 'session'`). The menu names the signed-in user and has **Account settings** and **Sign out**, so signing out takes two clicks and is never beside Settings. An item runs after focus is back on the button.

**Sign out:** First it reads the device choice again (`prksBrowserScope.trustedDevice()`). On a shared device, or while the choice is not known, it signs nothing out and opens Settings on Account, which starts **Sign out of this browser** with the removal of the account's data (see Settings, Account). On a trusted device every open tab may refuse first, as on any leave (`prksWorkspaceLeaveAll`): a dirty editor asks, and choosing to stay leaves the session and every tab untouched. Then it ends the session through `prksBrowserScope.signOut()` and reloads to the sign-in page. Settings > Account **Sign out of this browser** on a trusted device takes the same path. A failure keeps the button and announces the error.

**Top ribbon:** Canonical global command bar. Controls use the same button primitives as elsewhere; “ribbon button” is not a separate semantic button system. Global search (`.prks-palette-launch`) remains visually prominent but restrained. Keyboard hint chips stay square (not pill). **Search or jump** and **New File** keep their words beside an open Details panel. When the row gets narrow, the shortcut hint goes first, then the word of Search, and the word of New File last. A control without its word keeps its name and tooltip.

**Reader:** A member with the Reader role sees no control that changes the Library. `browser-scope.js` puts `data-prks-read-only` on `<html>` before the first paint, and one rule in `style.css` hides the editing controls. A new editing control MUST be hidden there: put `data-prks-edit` on it, or give it a `data-prks-role` that ends in `-mutation-control`, `-edit-control` or `-create-control`. A message that asks for a change names only the state for a Reader (“No tags yet.”). A Work opens with its notes in preview, its reminders read-only (hidden when empty), and its PDF without annotation tools; filters, search, selection, citation and layout controls stay. The top ribbon says **Reader** “You can read, search and cite.” in secondary text; below 1100px only the word stays visible. Changes that the role stopped wait behind “N changes on hold” beside it. A form that is open when the role changes closes; one with typed text stays, without its Save button, and a dialog says that the text cannot be saved. A new Save button of such a form MUST be in the same rule; in a dialog, `ModalDialog` with `edits` does this and also holds Enter. The dialog offers Copy text and Discard, and with an editing role it asks once before it sends.

**Right panel:** Contextual auxiliary role. PDF annotations live in the PDF viewer's Annotations drawer, not in the right panel. Cards, fields, and actions inside it use the same primitives as the main page, at denser sizing where needed. Do not create a separate right-panel design system.

**Highlights beside Details:** On the page of a file the right panel has two content tabs, **Details** and **Highlights**. The device keeps the tab that was open last. An action that edits details, such as Bibliographic details, opens Details; a form that is open there stays when the other tab shows. **Highlights** lists the marked text that can go into the note: a search field, a menu for the highlights of this file, its Projects, its Folder or the whole Library, and a menu for the meaning. It starts at the first Project of the file, else at its Folder. A row has the color and icon of the meaning, the sentence in the serif font, the source as in a citation, “used in this note” in bold when the note links to it, and **Insert**; a row with a comment also has **Insert with comment**. The sentence opens its PDF or e-book beside the note, in the pane that showed the last one, or in a new tab where no pane fits. The highlighter tool of the notes toolbar opens the tab with the cursor in the search field; Arrow Down goes to the list, the arrows, Home and End move in it, and Enter inserts and returns to the note. Without a cursor in the note the quote goes to its end, and a line above the editor says so. Where the panel is a drawer, inserting closes it. A Reader sees the list without Insert.

**Highlights for another text:** Under a long text field of an Argument, Concept, Position or Project stands the quiet button **Insert a highlight**. It opens the same list in the right panel, with the heading “Highlights for “…”” and a close button, and without the tab Details. The list starts at the first Project of the record, else at the whole Library. It ends with its field, with its close button, with Escape or the browser's Back (the form stays open), and when its panel or drawer closes or the navigation drawer takes its place. The list opens a closed Details panel without a change of the stored choice, and the panel closes again with it. In a text without Markdown the sentence stands in quotation marks with its source after it.

**Definition and Description** of a Concept and a Position are edited in their place on the page, as an Argument is, not in a dialog. The section keeps its heading, and the other edit controls of the page wait until Save or Cancel. Ctrl/Cmd+Enter saves. Escape cancels and asks before it drops changed text. When the text changed elsewhere, a line above the field says what it is now, and the draft stays.

### Back

The browser's Back (the Back button or gesture of a phone) closes the topmost layer first and leaves the page as it is. A layer is a dialog, an open menu, the open list of a field, a hint, the highlights for a text field, the workspace menu, the folder picker, an annotation popup, or a menu of the PDF viewer (toolbar menus, the menus beside a selection). In a small window the navigation drawer, the Details panel, the annotation sheet, the outline and the notes drawer are layers too, because they cover the page. Back does what Escape does for that layer: a form with text asks first, and a list inside a dialog closes before the dialog. With no layer open, Back goes to the page before. The sign-in is a layer only where it has "Not now": else there is no page behind it to return to.

---

## Theme model

Retain `system`, `light`, and `dark`.

A change of the theme, in Settings or by the system, applies in place and never reloads the page. A component that keeps colours outside CSS, such as the graph canvas, MUST draw again when `data-theme` or `prefers-color-scheme` changes.

Primitives derive from semantic tokens. Encode light/dark differences on the tokens once. Do not duplicate large blocks of `:root[data-theme="dark"]` and `prefers-color-scheme: dark` for the same component when a token can carry the difference. The root `color-scheme` follows the PRKS theme, not the OS, so native controls, scrollbars and pickers match it. Native checkboxes and radios use `--accent` and the shared focus ring.

Do not rewrite functional third-party overrides merely for aesthetic purity.

---

## Responsive strategy

Design for desktop application, medium/narrow application window, mobile/narrow PWA, and tiled containers.

**Viewport media queries** are for genuine application-shell transitions:

- sidebar drawer
- right-panel overlay
- global mobile chrome

**Container queries** are for feature/page layout decisions:

- Work page internals
- cards / list density
- toolbars
- tiled tab contents
- detail layouts

**Low windows** (at most 500px high, 480px to 900px wide: a phone in landscape): most of the height goes to the page. The tab strip and the top ribbon share one row, without the brand. The contextual back arrow stands in the PDF toolbar. Together they take at most 100px above a PDF. The last item of the rail, **More**, stays at the bottom while the other items scroll under it. No action is removed.

Every component should specify one of: fluid, compact, stacked, or overflow-scroll where semantically required. Do not hardcode `viewport >= X` into page components.

Minimum-width philosophy: components adapt instead of shrinking their desktop internals until they break. Touch/coarse-pointer hit areas must remain usable on mobile without making desktop oversized.

---

## Accessibility contract

### Keyboard

Every clickable non-native interaction must be keyboard-operable.

**Shortcut letters** follow the letter that the layout prints on the key. A layout of another script (Cyrillic, Greek) has no such letter, so there the place of the key on a US keyboard decides. Every shortcut with a letter asks `prksShortcutLetter` (`frontend/js/shortcut-letter.js`) and never compares `event.key`. Signs such as `/` and `?` go by the sign that is typed.

`/` focuses the filter of the page in the focused pane, and `?` opens **Keyboard shortcuts**, which the command palette also opens. The filter is the first visible `input[type="search"]`, or an input marked `data-prks-page-filter`. A page without one leaves the key alone. Neither key acts while a dialog is open, or while focus is in a field, the Notes editor or the PDF viewer. The dialog has a switch that turns both off in this browser, and the `S` of the PDF viewer too, as WCAG 2.1.4 requires of single-character shortcuts. List each new application shortcut in that dialog.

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

Dense desktop visual controls may be compact. A control is at least 24 × 24 px, and 44 × 44 px on a touch screen. Links inside a sentence are free.

### Color

Never the sole carrier of state.

### Contrast

In both themes, text has at least 4.5 : 1. Large text, icons and the parts of a control that carry meaning have at least 3 : 1.

### Reduced motion

Respect the setting **Animations** and, with its value System, `prefers-reduced-motion: reduce`. No functionality depends on animation finishing.

### Text zoom

Layouts must tolerate browser zoom without important controls disappearing.

### ARIA

Use native HTML semantics first. Workspace splitters use `role="separator"`, `aria-orientation`, `aria-valuenow` where applicable, and keyboard arrows.

---

## Interaction feedback contract

Established by the Usability Polish 10 pass. Governs how async mutations, destructive actions, and copy actions communicate with the user.

- **Async mutations expose busy state and prevent duplicate submission.** A button whose click starts an awaited request disables itself, sets `aria-busy="true"`, and shows an active verb (`Saving…`, `Adding…`, `Linking…`) before the request starts — not after. `prksSetButtonBusy(button, busy, { busyLabel })` in `frontend/js/ui.js` is the shared helper: it snapshots the idle contents on the first `busy(true)` call and restores them exactly (icon markup included) on `busy(false)`, so it is safe to call from a `finally` block unconditionally. Not every button needs this — navigation, disclosure toggles, local-only filters, and local copy actions do not have meaningful request latency and stay untouched.
- **Failed mutations always restore the control.** Every converted action restores busy state in a `finally` (or an equivalent guaranteed path), so a rejected request never leaves a control stuck disabled. The user can always retry without a route reload.
- **A Settings read control that disappears keeps keyboard focus nearby.** When Retry, Try again or a Refresh that a failed read removes had focus, focus moves to the first control at or after the place the Retry had, such as the list it loaded. It never moves back to an earlier control such as Sign out. With no control after it, focus goes to the panel itself. A Retry that stays after another failure gets focus back once it is no longer busy. Focus the user moved elsewhere stays there.
- **Errors stay near the action when there's a local surface for them.** Prefer an inline field/status message over a modal alert for recoverable async failures. Reserve `prksAlertDialog`/`prksConfirmDestructive` (`frontend/js/ui.js`) for cases with no local surface, duplicate-entry conflicts, or explanatory content that needs acknowledgement.
- **Successful saves do not require acknowledgement.** A normal save updates the UI (and usually closes the editor) rather than leaving a permanent "Saved!" banner or popping a confirmation dialog. A temporary inline "Saved" status is fine when the surface doesn't otherwise visibly change. Autosave (File notes, private/reminder notes) stays deliberately quiet — no new animation, no visual promotion beyond its existing tertiary status line.
- **Destructive confirmations name the destructive action.** The confirm button reads `Delete Person`, `Delete annotation`, `Remove from group`, etc. — never a bare `Confirm`/`Yes`/`OK` when a concrete verb is available. `Delete` destroys the entity itself; `Remove` ends a membership/relationship; `Unlink` ends a relationship between two records. `Cancel` stays `Cancel`.
- **Native dialogs are avoided except for one documented, intentional exception.** `window.confirm` is reserved for the synchronous pending-annotation-sync leave probe in `frontend/js/pdf-work-runtime.js` (`pdf-sync` on `prksTabLeave`). See `AGENTS.md` for why this one stays synchronous. Person profile and Work metadata dirty-route guards use the styled `prksConfirmUnsavedRouteLeave` Promise, with `Keep editing` as the safe action; the leave preflight awaits it before mutation. The Person profile and Playlist panel **Done** ask the same confirmation before they close a dirty draft. An approved preflight is not asked again when the route renders. Every other confirmation — including both PDF annotation-delete entry points — goes through the styled confirmation system.
- **Copy feedback reflects the actual Clipboard promise.** Show “Copied” only when the clipboard write succeeds. On failure, show “Copy failed”. Restore the idle label or icon after a short interval. Classic icon buttons use `prksFlashInlineCopyButton`. Vue buttons render translated feedback from component state so language changes update the live label.
- **The status control** (`WorkStatusControl.vue`) changes a status where it is shown, without a form. A click opens the badge from right to left into the five status symbols; its right edge stays, it covers the word “Status”, and nothing else moves. A choice slides the mark to the new symbol, closes the row to the right and saves at once. It is saved also when the user leaves the file at the same moment. Opening and closing take about 250 ms and stop with the reduced-motion rule. The name of a symbol shows above it for the pointer and the keyboard focus. Left and Right, Home and End move without saving; Enter or Space chooses. Escape, a click outside, Back, or the present status close it without a change, and the focus returns to the badge. A symbol is 34 by 28 px, 44 px on a touch or narrow screen. The button is named “Status: In Progress”; the choices are a named group of buttons with `aria-pressed`. In an open file, the palette offers the same choices as “Set status: …” once something is typed.
- **One message after a change that can be undone.** A change of a status, folder, tag, playlist or its order, person link or group member says what changed and for how many files, and offers **Undo** (`window.prksShowChange`, `ChangeMessage.vue`). There is one message at a time: the next change replaces it. It is at the bottom left of the page area, above the bar for selected files, and never moves the page or takes the focus. It stays for 8 seconds, and as long as the pointer or the focus is on it. A polite live region reads it once. Ctrl/Cmd+Z presses Undo when no text field, notes editor, PDF or dialog has the focus, also after the message is gone. Escape closes it and gives the focus back. While Undo works, the button says so. If Undo cannot finish, the reason is below, and Undo stays. Undo is a new change through the normal sync, also offline, and gives every file its own earlier value. A file that has a newer change stays as it is, and the message says how many. Changes that cannot be undone keep their question.
- **Finished files.** When the user sets one or more files to Completed, the same message is a light card with a heading **Finished**, a book that drops into its place on a shelf with a check mark (once, 1.6 s), and “Epiphenomenal Qualia is on your shelf. 100 of 278 files are read”, or “5 files are on your shelf.” for several. Place, time, Undo and keyboard are those of the message. The card first says “1 file is now Completed”, and that stays when this device does not know the numbers within 0.6 s or its list of files misses one of them. A title longer than about 80 letters is cut. No message is higher than 40% of the window; a longer one scrolls. Imports, synchronization and restores show nothing.
- **No other notifications.** Do not use this message for plain saves, or for errors and progress of anything but its own Undo. One exception: a control that saves at once and has no line for an error (the status control, a palette command, files dropped on a folder) says here, without Undo, that nothing was saved. The other one: New Folder on a page that is not a Folder leaves that page open, and this message says “Folder Ethics created” with a link **Open folder** in the place of Undo. A notification center, other toasts and progress overlays are out of scope: inline status regions, inline field errors, temporary button feedback, and the existing confirm/alert modal cover these needs.
- **Focus-visible and reduced motion are application-wide, not per-feature.** New interaction states must render through `:focus-visible` (never suppress focus without a replacement) and must follow the setting **Animations**. Only its value “Follow the system” reads `prefers-reduced-motion`.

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

Shared styles and tokens are in `frontend/css/style.css`. A Vue component may have scoped styles for its own layout, with tokens only, and never with its own colours, text sizes or corners. No other style tool, and no extra stylesheet request.

Sections of `style.css`, in order:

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

Who uses each shared class, and where its rules are: [Shared CSS families](docs/frontend-migration-boundaries.md#shared-css-families).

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

**Mentioned in notes** lists the file notes and the Notes that link to a file (Work panel) or a person (their page): the title of the note's file or of the Note, then the text around each link with the link marked. The notes of the file itself are left out. The section is absent when nothing links to the record. It shows five notes, the one changed last first, then **Show all 12**. A click opens the file or the Note at that link, marked until the next change of the text. The question before deleting a file or a person says how many notes of both kinds link to it.

**In Research Projects** groups a record’s references by project in the Work panel and on Person, Concept, Position and Argument pages. The section count is the number of projects. A project heading opens its overview. Each link below opens its exact evidence or linked record (`?link=`), with the question and evidence role where applicable. A linked question in another project uses `?question=`. Focus and the outline identify the destination on arrival. A missing destination leaves the project available with a short notice.

Research detail pages (Concept, Position, Argument) share one section hierarchy: `.research-entity` containing `.research-entity__section` blocks, each opening with a `research-entity__section-head` (title, optional count, optional section-local action button) from `PrksResearchSectionHead`. A section's edit action lives in that section's own head, never floating in a trailing paragraph below unrelated content. Relationships (Concept parents/subconcepts, Position's targeting Arguments/Stances, Argument targets/sources/responses/mentions) render as real anchors via `PrksResearchRow`, never clickable `<div>`s or bare `<li><a>` lists — this preserves keyboard activation, context menu, Ctrl/Cmd-click, and workspace tile interception for free. Argument detail is the reference structure other research entities are brought toward, not a page redesigned to match them. A record is renamed, described and deleted on its own page: Rename and Delete are in the page header, and an edit that another tab or device overtook opens again with the draft and the newer text.

When the same Research Project field changes in an open draft and elsewhere, keep the draft editable. Show the saved value beside its own Keep on save controls in the overview, questions and link editors. Let readers expand long notes in place. My draft is the default. Keeping every changed field as Saved closes the form without queuing an edit. Choosing Saved leaves the draft available for review and recovery until Save. Editing the field again selects My draft.

Research Projects (`#/projects`, #315) are the first sidebar item of the Research group: a Project gathers the records below it. The index uses `PrksResearchRow` with the same local search. When the list holds Projects in two or more states, a state choice group (All first) narrows it together with the search; a state that leaves the list resets the choice to All. The detail page uses the `.research-entity` section hierarchy: Overview (purpose, scope, description; Edit in the section head), Questions, Open problems and Linked records. Questions and subquestions are one nested list with Edit, Add subquestion and quiet-danger Delete on each row; a subquestion indents under a left rule. A reorder button beside the section count switches that section to Move up/down arrows on rows with siblings. After a move, focus stays on the moved row's arrows. An open problem reads "Your claim" because it is the researcher's own statement about a gap. Its evidence groups by role (Supporting, Contrary, Answers, Related). Each evidence row links to the canonical record and shows the researcher's note under it, so interpretation never reads as a property of the record. Edits are inline forms with `PrksField` and `PrksEditStatus`; a stale revision shows the conflict status and the page reloads the Project. Links and evidence are added in the **Link records** window. Record pages (Concept, Position, Argument, Person, and the Work panel) show an "In Research Projects" section only when a Project references the record. Projects need a connection; offline, the route shows the shared connection-required state and record pages leave the section out.

**Link records** is one window for the Project, its questions and its open problems. The second line of a row tells records with the same name apart: author and year of a file, dates of a person, the verdict and the first target of an Argument or Stance, other names of a Concept. A box on each row chooses it, and one button links all of them (“Link 3 records”). The choice stays while the search text changes; “3 chosen” lists it. In the search, Enter links the first match at once. With a choice made, Enter adds the row to the choice instead, and Ctrl/Cmd+Enter links all. A record that is linked there with the same role is marked “Linked” and cannot be chosen. **Passages** lists the Passages of one file in the same window, and Back returns to the search. When a link fails, the window stays open, names the record and keeps only that one chosen. The window has one height for every search. Closing it asks first only when records are chosen.

**Find in project** searches the loaded overview, questions, open problems, evidence and linked records in reading order. Results show the parent question and a matching excerpt where relevant. Selecting one replaces the list with previous, next, return and close controls at the record. Search leaves inline editors mounted and uses saved text. Jumping to a record hidden by the Linked records filter clears that filter. On narrow screens, the project title and summary span the width below the actions.

In a header 36rem wide or narrower (`.prks-record-header`: Project, Concept, Position, Argument), the record name takes the full width and the actions move to the row below it. In a Project the question is the strongest text of its block (`--text-lg`, semibold) and the titles of its linked records are lighter (`--text-md`, medium). A question count includes subquestions at every level.

**Delete on a detail page** follows one rule for every record. It is a quiet `.prks-btn--quiet-danger` button (transparent until hover or focus, then red), never as prominent as the actions used every day, and it is always the last action of its place:

- In the page header, after the frequent actions and with a small leading margin (`.prks-page-action--destructive`): Folder, Playlist, Saved View, Concept, Position, Argument and Project.
- In the disclosure in Details that also holds Merge, after Merge: File and Person. A disclosure or menu is never made for Delete alone.
- At the end of the edit form: Person Group.

It always asks for confirmation. A delete that PRKS knows the server refuses, such as a Folder that holds files or a Concept that a file note mentions, says so and does not ask.

Concept parents are picked by name or alias in the shared research picker, which leaves out the Concept itself, its descendants and the parents it has. Each pick and each remove button saves at once.

Graph inspector selection uses one `doc-meta-card` (identity, action, neighbor lists). Do not wrap each neighbor group in another bordered card.

Profile pages separate summary metadata (lifespan, aliases, groups) from long-form biography and from external references.

---

## Third-party integration boundaries

### CodeMirror

PRKS owns: the toolbar, the preview, the keys, the look of the text, the suggestion list (`frontend-app/src/note-editor/`).

CodeMirror owns: the text, the selection, undo, input methods, and which lines are drawn.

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

Workspace examples in the gallery are static visual specimens only.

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
| PDF toolbar buttons in a reader 520px wide or narrower | Touch target of 44 × 44 px | The buttons are 40 × 44 px on a touch screen, so that the toolbar fits one row down to a 360px phone | Permanent |
| CodeMirror internals | UI type scale, focus ring, square chrome | Editor mechanics and generated markup are third-party; PRKS styles the wrap, toolbar, and theme tokens only | Permanent |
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
| Browser feature notices and connection pill in a main column under 720px (`.prks-feature-notice`, `.prks-connectivity-indicator__label`) | Icon + text when the state matters | With their labels, the notices push New File out of the top bar on a 320px phone. So each notice shows its icon only, and beside a notice the connection pill shows its icon only too; their text stays in the accessibility tree. The notices share one button: a tap, a click, Enter or Space opens a Reka `Popover` with the full sentence of each, and Escape closes it and returns focus. The top bar has no room for an inline disclosure panel, so this is the one floating popover of the shell; it uses the overlay tokens and no shadow. Settings → Diagnostics shows the same sentences without a tap. A main column of 720px or more shows icon + text | Permanent |
| Future overlay shadow | `--shadow-*` is `none` | If a floating overlay later needs a shadow, document it here before shipping | Reserved |

---

## Maintenance

This document is updated in the same change that introduces a new primitive. The component gallery is updated in that same change. Production usage comes last.

Upcoming work that must not invent a parallel visual system:

- tiling / window-manager behavior refinements that must reuse existing chrome

Queued / syncing / conflict sync UI already ships with the durable outbox and
must keep using the operational-state contract above — do not invent a parallel
visual system.

---

## Approved, not built yet

One line for each approved change: what, which issue, when it was approved. The pull request that builds it removes the line.

The approved texts for D1 to D23 are in [#2512](https://github.com/Fooftilly/PRKS/issues/2512). The other texts are in the issue of the line.

| Change | Text | Issue | Approved |
| --- | --- | --- | --- |
| Icons: the PRKS set instead of Lucide | #2512, D1 | [#2464](https://github.com/Fooftilly/PRKS/issues/2464) | 2026-12-28 |
| File types: an icon instead of a square | #2512, D2 | [#2465](https://github.com/Fooftilly/PRKS/issues/2465) | 2026-12-28 |
| One colour for each kind of record | #2512, D3 | [#2474](https://github.com/Fooftilly/PRKS/issues/2474) | 2026-12-28 |
| Cards: size and offline sign on the cover | #2512, D4 | [#2470](https://github.com/Fooftilly/PRKS/issues/2470) | 2026-12-28 |
| Notes: one small sign for saving | #2512, D6 | [#2452](https://github.com/Fooftilly/PRKS/issues/2452) | 2026-12-28 |
| People and groups: portrait or initials, and the people of a group | #2512, D7 | [#2455](https://github.com/Fooftilly/PRKS/issues/2455), [#2485](https://github.com/Fooftilly/PRKS/issues/2485) | 2026-12-28 |
| Tags: a line for the use | #2512, D8 | [#2473](https://github.com/Fooftilly/PRKS/issues/2473) | 2026-12-28 |
| One look for lists | #2512, D9 | [#2475](https://github.com/Fooftilly/PRKS/issues/2475) | 2026-12-28 |
| The mark that slides, in a neutral colour | #2512, D10 | [#2491](https://github.com/Fooftilly/PRKS/issues/2491) | 2026-12-28 |
| Small charts that answer a question | #2512, D11 | [#2482](https://github.com/Fooftilly/PRKS/issues/2482), [#437](https://github.com/Fooftilly/PRKS/issues/437) | 2026-12-28 |
| Where the accent may stand | #2512, D12 | [#2481](https://github.com/Fooftilly/PRKS/issues/2481), [#2494](https://github.com/Fooftilly/PRKS/issues/2494), [#2482](https://github.com/Fooftilly/PRKS/issues/2482), [#2484](https://github.com/Fooftilly/PRKS/issues/2484) | 2026-12-28 |
| PDF toolbar and menus as PRKS controls | #2512, D18 | [#2513](https://github.com/Fooftilly/PRKS/issues/2513) | 2026-12-28 |
| One header for every record page | #2512, D19 | [#2509](https://github.com/Fooftilly/PRKS/issues/2509) | 2026-12-28 |
| A page without a repeating Details panel | #2512, D20 | [#2510](https://github.com/Fooftilly/PRKS/issues/2510) | 2026-12-28 |
| Status colours in the dark theme | #2512, D21 | [#2508](https://github.com/Fooftilly/PRKS/issues/2508) | 2026-12-28 |
| Find in notes marks every place | #2512, D22 | [#2504](https://github.com/Fooftilly/PRKS/issues/2504) | 2026-12-28 |
| Text taken from a note, shown without its signs | #2512, D23 | [#2506](https://github.com/Fooftilly/PRKS/issues/2506) | 2026-12-28 |
| Movement that explains something | In the issue | [#2461](https://github.com/Fooftilly/PRKS/issues/2461) | 2026-12-28 |
| New logo in the style of the icons | In the issue | [#2486](https://github.com/Fooftilly/PRKS/issues/2486) | 2026-12-28 |
| PRKS Linija for the names of pages and the logo | In the issue | [#2477](https://github.com/Fooftilly/PRKS/issues/2477) | 2026-12-28 |
| A picture in the empty notes field | In the issue | [#2448](https://github.com/Fooftilly/PRKS/issues/2448) | 2026-12-28 |
