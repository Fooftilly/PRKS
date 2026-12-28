# Offline entity surfaces

This leaf contains the current offline route, durable-mutation, validation, and cached-surface semantics for Research Graph, Work notes, Concepts, Positions, Arguments/Stances, and People. Read `offline-foundations.md` first. Load `offline-entity-coherence.md` as well when the change touches coherence-domain invalidation/generation rules or Person Group / Playlist projections.

## Research Graph

Research Graph caches the **server-generated projection snapshot**, never a
local reconstruction from partial entity/index caches. The existing `entities`
store holds two independent fixed entities, `research-graph-core / snapshot`
and `research-graph-people / snapshot`, in coherence domains of the same names.
Neither domain contains list keys; no IndexedDB schema/version change is needed.
Core uses `/api/research-graph` (`people_included: false`); People uses
`/api/research-graph?people=1` (`people_included: true`). A Person focus requires
the People snapshot; other initial focus types use core. No fallback across
variants, no second-variant prefetch, no background rebuild after mutation, and
no service-worker Graph JSON caching. Cache only `{nodes, edges, meta}`. Layout,
positions, zoom/pan, selection/inspector, Find, filters and opened panels remain
ephemeral in the owning TabContext; Graph remains non-tileable.

`prksOfflineResearchGraphFetch()` in `app.js` delegates to
`prksOfflineDetailFetch()` and passes strict validation before authoritative
publication and before cached data reaches Cytoscape. Validate counts, bounds
(2,500 nodes / 7,500 edges), types, unique IDs, canonical routes, endpoint
existence/type compatibility and requested variant. A malformed 200 is a route
error and leaves the previous good snapshot intact. A corrupt cached snapshot
is discarded best-effort by exact kind/id and becomes offline-unavailable.
HTTP 413 retains `graph_too_large` at this adapter boundary; fail-soft
`derived_note_edges_available: false` remains authoritative/cacheable.

The route injects the snapshot loader and a provenance callback into the Graph.
Use the normal offline banner for every cache-served variant. Missing initial
snapshots are explicitly unavailable offline; a failed People toggle preserves
the current graph, restores its checkbox, and explains the missing variant.
Local Find/filter/layout/inspector interactions stay enabled offline. Graph
nodes and Concept/Position/Argument/Person "View in graph" actions are ordinary
`prksNavigate` navigation: destination routes own cache availability. Mutation
controls stay guarded.

Graph coherence follows the projection's canonical inputs, independently from
the entity-detail domains. `prksMarkResearchGraphCoreChanged()` synchronously
starts both Graph-domain invalidations without awaiting either best-effort sweep;
`prksMarkResearchGraphPeopleChanged()` invalidates only People Graph. Separate
generations preserve core after a People-only edit. Stale in-flight GETs cannot
repopulate invalidated snapshots; cleanup failure blocks only the affected domain.

- Core + People: Concept create/update/delete/parents, aliases included; Position
  create/update/delete; Argument create/update/delete/sources/targets; every
  successful Research Notes save (including stale UI completions); Work
  metadata/display save through `prksMarkWorkTitleChanged()`; successful Work delete.
- People only: Person canonical first/last-name changes; existing Work Author
  role changes through `prksMarkWorkRoleChanged()` (credit-name edits may
  conservatively invalidate too).
- Neither: non-name Person edits; ordinary Person creation;
  non-Author roles; Person Groups/memberships; Playlists/reorder; Work
  status/folders/tags/progress outside the conservative metadata-save helper;
  managed PDF save/annotations; plain Work creation, including Author roles on
  that new unreferenced Work. Playlist inline Work rename inherits the shared
  Work-title hook. Failed canonical mutations retain eligibility.

## Work notes

Work notes are **local-first**. Research Notes (`SET_WORK_RESEARCH_NOTE`) and
Reminders (`SET_WORK_PRIVATE_NOTE`) are independent whole-document revisioned
aggregates. One user decision is one body and one conflict. The Work detail
carries each body with its revision (`research_note_revision`,
`private_note_revision`), read in one snapshot; an edit takes both from the
same Work read. The ACK patches the cached Work field and its revision
together, and only when it is newer than the cached pair. A Research
ACK also fences Concept, Argument and Research Graph (core and People)
derived projections when the body changed *or* the canonical revision
advanced past the operation's observed base (stale convergence onto the
same text). A same-revision no-op does not. The browser must not parse
the body to decide that. A Private ACK never invalidates those
projections. Folder private notes are not this family.

### Note editor sessions

These rules cover the browser sessions of the Work Research Notes editor
(`workResearchNoteSession`), the Work Reminders field (`workPrivateNoteSession`)
and the Folder Reminders field (`folderPrivateNoteSession`). All three live on
the owning TabContext, so Main and Secondary never share a draft.

- One record owns a session's save state: its text, edit generation, save
  tokens and state (`committed`, `drafting`, `saving`, `blocked`, `error`).
  `frontend-app/src/lifecycle/note-save.ts` (`prksNoteSave`) makes every
  change to it. A save captures the edit generation it sends; only the newest
  save settles the session, so an older answer never changes it. `committed`
  means the durable save path holds exactly the text the session shows. A
  queued save is not yet acknowledged and can still be refused; the editor
  shows "Waiting to sync" from the save result until it is. A new editor reads
  the queue once: a reload, or the page drawn again on a reconnect, shows that
  the note waits or that it is saved. The editor
  status, the tab marker and every reader derive from that record
  (`noteSaveView`); the editor resource stores no copy. A Vitest check fails
  any other write to these fields in `works.js`, `ui.js`,
  `work-note-recovery.js`, `work-notes-state.js` or `workspace-tabs.js`.
  Research Notes map `scope_busy` to `blocked`; Reminders map it to `retry`
  (drafting, sent again). A Reminders session that carries a body saved by
  the previous session of its tab starts from `handOffNoteSave`; one that
  shows the body another session saved becomes committed through
  `adoptConfirmed`.

- A save started for one Work never paints onto another. A same-Work refresh
  still receives that save's settlement when no newer edit replaced it. A
  later generation of the TabContext does not take the save's status.
- Status: a finished save with nothing queued says All changes saved; a
  queued save says it is waiting to sync, or saved locally while offline. An
  acknowledgement reads as saved only when the acknowledged body is the
  editor body and no newer revision is drafting, saving or blocked. A thrown
  save stays Error saving changes; a domain result keeps its own message.
  When the editor shows the body of a Research Notes row the server refused
  (`conflict`), it says "Not saved: this note changed elsewhere. Resolve it
  in Diagnostics." on the runtime's change event and on every mount, never
  "Waiting to sync" (#609).
- `scope_busy` (an earlier attempted note save still holds the aggregate)
  keeps the body `blocked`. One owner-scoped retry re-enqueues the live body
  once no unsettled row for that Work is left (on a sync event or a
  backed-off timer) and stops on a newer edit, a generation change, cold
  release, editor disposal or destroy. The retry keeps the base the body was
  refused against unless the observed base is unchanged or advanced only to
  this session's own last queued body from that same base.
- A blocked body equal to a base that predates the blocking save's outcome is
  shown as "Not saved: this note changed elsewhere", never as saved. A base
  advanced to any other body never becomes a silent overwrite; when another
  browser tab sent the blocking row the result may surface as
  `REVISION_CONFLICT` in Diagnostics (cross-tab base coherence is #476).
- The leave flush also sends a blocked or drafting session with no debounce
  timer. A blocked body is only in memory; reload durability is the editor
  recovery store (#466).
- Reminders (Work and Folder, one lifecycle in `ui.js`
  `PRKS_PRIVATE_NOTE_FAMILIES`): an 850 ms debounce; a session holds unsaved
  text across entity switches and leaves only when the pane takes it back or
  that exact text is saved. The text keeps the base it was typed on
  (`session.editBase`), pinned only when the field showed that body or an
  unsettled row queued on that revision. Only the session's own
  acknowledgement, or one that stored exactly the text its editing began
  from, moves the base; otherwise the save conflicts (`changed_elsewhere`)
  instead of overwriting. A Folder session names its own queued row as the
  only one it may replace (`saveFolderFields`' `expected` op id), so another
  pane's or tab's unsettled row is never coalesced over.

## Concepts

Concepts are **local-first**. Creating one, editing its definition, renaming it,
changing its aliases, reparenting it and deleting it are durable operations
(`CREATE_CONCEPT`, `SET_CONCEPT_FIELD`, `SET_CONCEPT_IDENTITY`,
`SET_CONCEPT_PARENTS`, `DELETE_CONCEPT`) -- see *Concepts (3H)* in
`docs/local-first-sync.md`. The NAME and the ALIAS SET are ONE aggregate,
because renaming keeps the old name reachable as an alias so that existing notes
go on resolving; do not split them. The parent set is one structural judgement,
not a collection of edges. Name-or-alias uniqueness and acyclicity stay
canonical, and `CONCEPT_IN_USE` still refuses a Concept that notes name.

The read cache below still backs the pages themselves. The Concept index uses
the `lists`
store under the stable key `concepts:index`; Concept detail uses the `entities`
store under `kind: 'concept'`. The two caches are independent by design and the
index deliberately does **not** prefetch every Concept detail — seeing a Concept
in a cached index is not a promise that its detail was cached, and an unopened
Concept correctly reports "not available offline" rather than "Concept not
found." Index search stays entirely client-side over the already-loaded array
(zero API requests offline, and no offline FTS). Every Concept mutation surface
(New Concept — including the `prksCreateConceptFlow()` entry point used from
Work Research Notes — Rename, Delete, Definition, aliases, parents) is durable
and carries **no** connectivity guard. What they can still refuse is an unknown
base, via `prksConceptBaseUnavailable()`, and a base that changed elsewhere
since the editor opened. Definition, aliases and Rename each save from a
session that pins its base when the editor or prompt opens. Rename and the alias
editor share the identity session from `prksBeginConceptAliasesEdit`. A session
whose unsent row settled since it opened saves only when PRKS holds what it
showed; the store writer and the session compare an identity through one rule,
`prksConceptIdentityRow`, and the store checks the session's row in the
transaction that writes. Rename and `putConceptAliases` both require their
session. "View in graph" navigates normally;
the Graph route owns snapshot availability. Concept mutation controls are not
connectivity-gated in the Vue Concepts surface; a future server-bound Concept
action would need an explicit offline decision rather than a default disable.

An unavailable cached list is not an empty one. A cached `[]` that the server
genuinely returned may render the ordinary "No Concepts yet." empty state (with
New Concept available offline); *no* cached list must render an explicit
page state "You are offline", with the reason "Concepts not available offline".
A vocabulary this device could not read is still a page when the durable queue
holds a Concept created here. The shape guarantees the old `fetchConcepts`/`fetchConcept` helpers provided are
not lost by routing through the runtime: a wrong-shaped *server* body is a route
error, while a wrong-shaped *cached* body makes the cache unavailable (the
runtime drops it), never a silent empty list or a false "not found."

Authoritative shape acceptance happens **before** cache publication. An
offline-capable read passes a `validate` callback to
`prksOfflineReadEntity`/`readList`; the runtime applies it the moment the body
parses and rejects a bad one as an ordinary non-404 domain error, so nothing is
written to the cache. A reachable server that answers HTTP 200 with the wrong
body must never overwrite a previously good snapshot — doing so turns one bad
response into a route error *now* plus an unavailable-offline Concept domain
*later*. A validator that itself throws counts as rejection, never acceptance.

## Research Projects

Research Projects are **local-first**. Projects, questions, open problems and
links are durable operations -- see *Research Projects (3K)* in
`docs/local-first-sync.md`. The Vue feature
(`frontend-app/src/features/projects/`) MUST write only through the store
writers and MUST NOT call a write route. The entity cache (`project`,
`project-index`, `project-references`, `research-graph-projects`) holds acknowledged values only; pending
operations are applied for display by `frontend/js/project-state.js`. A
refused operation is listed on its Project page and is no part of the shown
Project. Both routes open offline from the cache.

## Positions

Positions are **local-first**. Creating one, renaming it, editing its
description and deleting it are durable operations (`CREATE_POSITION`,
`SET_POSITION_FIELD`, `DELETE_POSITION`) -- see *Positions (3I)* in
`docs/local-first-sync.md`. `name` and `description` are INDEPENDENT fields, not
an aggregate: nothing in the schema links them, and joining them would make an
unrelated description edit conflict with a rename. `POSITION_IN_USE` still
refuses a Position an Argument targets, and the deletion is a tombstone, so a
refusal makes it visible again.

The read cache below still backs the pages themselves, and follows the Concept
pattern
exactly: the index uses the `lists` store under `positions:index`, detail uses
the `entities` store under `kind: 'position'`, the two caches are independent,
the index never prefetches details, and index search stays client-side over the
already-loaded array. The New Position control is available only when the Position index is
available. After the prompt, `ownsIndex(owner, generation)` is re-checked
immediately before `createPosition()` so the tab still owns the Positions route.
These are availability and lifecycle guards, not connectivity guards;
`CREATE_POSITION` remains durable offline when the index is available. Position detail's own
shape guarantee is stricter than a Concept's: the authoritative body must carry
an `arguments` array, while the per-Argument display fields (kind,
verdict_label, …) stay optional, matching what the server actually promises.

"View in graph" and a cached Position's Arguments & Stances rows are **ordinary
PRKS routes** in every runtime state — each destination works offline if that
Argument's own detail was previously cached, and otherwise reports the Argument
route's own "not available offline". Positions gained offline support before
Arguments did, and for that slice the rows were marked `aria-disabled` with an
"Arguments and Stances are not available offline yet" activation guard; that is
obsolete and `positions.js` must not reintroduce it. `POSITION_ARGUMENT_LINK_ROLE`
survives for styling and test identification only and is deliberately absent
from `POSITION_CONTROL_SELECTOR`. Ordinary workspace navigation already owns
plain/middle/modified clicks and route ownership, so a second Position-specific
policy layer could only get that wrong. What has not changed is the underlying
rule: an embedded summary in one entity's read model is not a cache of the
entity it summarises — a cached Position row is not a promise that the Argument
detail behind it was cached.

`prksBindPositionOfflineState()` settles all of that live on a
TabContext-owned, one-binding-per-container contract.

## Arguments / Stances

Arguments/Stances are **local-first**. Their five durable operations are
`CREATE_ARGUMENT`, `SET_ARGUMENT_FIELD`, `SET_ARGUMENT_SOURCES`,
`SET_ARGUMENT_TARGETS`, and `DELETE_ARGUMENT`. Both kinds are one record family
and one cache: entity `kind: 'argument'` covers Stances too (a Stance is an
Argument with `kind: 'stance'`), and there is no separate `stances` domain.
Construction mints a permanent distributed `A-` id and carries the initial
scalar state, sources, and targets in ONE atomic operation. Response creation
must include the parent target there; Create from Work must include the Work
source there. Never decompose either into a construction followed by an
aggregate mutation.

The three scalar fields (`name`, `kind`, `main_text`) are independent conflict
units. Sources are one ordered aggregate under
`argument-sources/[argument_id]`. Targets are one ordered aggregate under
`argument-targets/[argument_id]`, spanning both physical Position-target and
Argument-target tables; never split those tables into separate durable
families. Later editing intentionally produces independent scalar/source/target
operations. The editor must compare acknowledged base, effective displayed
state, and draft separately and enqueue only units the user changed.

The index caches the **complete unfiltered collection** under one key,
`arguments:index`. The route always fetches `/api/arguments` without a `kind`
parameter and applies `?kind=` locally via `prksFilterArgumentsByKind()`. That
is deliberate: visiting the Stances tab online warms the cache for All and
Arguments too, and switching tabs offline needs no separately cached
server-filtered list. Never introduce `arguments:index:argument` /
`arguments:index:stance` keys. A legitimately empty *filtered subset* (a cached
list with real Arguments and zero Stances) still renders the ordinary "No
Stances yet." empty state — only a missing cached list is offline-unavailable.

Cached relationship links are ordinary PRKS links, and every destination decides
for itself whether it has cached data: a target Position, a target or response
Argument, a source Work, and a note-mention Work each resolve through their own
route and their own offline state. There is no Argument-specific navigation
fallback. "View in graph" likewise delegates availability to the Graph route.

Validators require what the renderer and the links actually walk, and nothing
more. That includes every *nested* row a template iterates: a source's
`authors[]` entries need a usable Person id because the author label is built
from each of them, so an unusable row there is a crash rather than a cosmetic
gap — while `first_name`/`last_name`/`credit_name` stay optional, since any of
them may legitimately be empty. The same rule is why targets need a `type` and
responses a valid `kind`.

Argument mutation controls remain live offline. Edit pins a session when it
opens (`prksPrepareArgumentEdit`): the form the editor shows and the base read
then. Opened online, the base is each field's and each list's value/revision
pair read together and kept in `argument-edit-base`, so a later disconnect is
safe. Offline, a field's or list's base is that pair where the cached detail
shows its value. A Save writes
only what the draft changes from the pinned form, measured from the pinned base,
and refuses a changed field or list whose shown value the base cannot prove as
changed elsewhere. A pending edit the form showed is measured from its own
base revision while unsent, and from its acknowledged pair once acknowledged
before Save; a retry after a partial Save sends only the units that failed.
With no base when Edit opened, a Save measures each changed unit from a pair
read at Save; with no base then either, saving is refused as an unknown-base
condition rather than guessing revision zero. A pending local construction needs
no server read. Pending/syncing deletes tombstone the
record; a canonical refusal restores it while Diagnostics retains the conflict.
Pending names overlay Position rows, Argument target/response rows, pickers, and
existing Graph nodes. Graph topology is never invented from pending state.

## People

People are **local-first**. Creating a Person, editing a profile field by
field, changing their groups and deleting them are durable operations
(`CREATE_PERSON`, `SET_PERSON_METADATA_FIELD`, `DELETE_PERSON`, plus the Person
Group families below) that work with or without a server; `DELETE_PERSON` keeps
its canonical protection — a Person credited on a file is refused, never
cascaded. Editing which files a Person is linked to **from their profile page**
is still online-only; the same links are durable from the file's own People
panel.

The read cache below still backs the pages themselves. The index caches the
complete
collection under one key, `people:index`, and every role view is a local
projection of that same list in Vue (`PeopleIndexRoute` filters
`projection.people` by role). Both routes go through
the single `prksOfflinePeopleFetch()` helper so a future People route cannot
introduce a second, role-filtered cache. Visiting one role view online warms
every other view. A legitimately empty *role subset* (cached People, none
holding that role) renders the ordinary empty role state; only a missing cached
list is offline-unavailable. Person detail uses `kind: 'person'`, and the two
caches stay independent — the index never prefetches details.

Person validators accept a sparse profile: no first name, biography, dates or
links is normal. What they do require is a usable id on every nested row that
becomes a route — `works[]` (→ `#/works/:id`) and `groups[]` (→
`#/people/groups/:id`) — and that `assigned_roles[]` entries are strings without
an allow-list, since canonical data carries roles like `Mentioned` that are not
navigable filters. Optional Person display fields must also be null/omitted or
strings when renderers/search operate on them as strings; linked Work `year` and
`published_date` follow the same rule. Validation protects type/shape, not
business completeness, so empty strings remain valid.

A Person's "View in graph" uses the People-inclusive snapshot. A Person's Group
chips are **ordinary PRKS links** — a
cached Group detail opens offline, an uncached one reports "Group not available
offline" — so Vue People markup (`PeopleIndexRoute` /
`PersonDetailRoute` `data-prks-role="person-group-link"`) must not reintroduce
the old `aria-disabled` / `click`+`auxclick` interception on that role. The
role string is for styling and test identification only and is deliberately
absent from classic `PERSON_CONTROL_SELECTOR`. Linked Work cards are ordinary
PRKS links for the same reason, so the Work route decides for itself whether it
has cached data — that is the main reason People is useful offline. There is no
offline-specific router: every one of these destinations is reached through the
same `prksNavigate` as online.

**Offline media policy.** Structured data only — portraits and Work thumbnails
are never part of the disposable cache. A Person route
mounted from cache sets `ctx.ui.personOfflineCached`, which suppresses the
portrait (`/api/persons/:id/profile-image`) and passes `suppressThumbnail: true`
to `PrksWorkCard` (`suppressThumbnail: true`), so a cached mount issues no PRKS media request and
shows the ordinary no-photo/empty-thumb presentation rather than broken images.
Portrait and thumbnail bytes are never cached — not in IndexedDB, not in the
service worker. Note figures are the one exception (#1351): a figure's saved
copy (`/api/remote-images?url=…&figure=1`, which only the Markdown sanitizer
emits) is kept in the page's scoped cache, as a managed PDF is, so a note read
offline shows the figures it showed online. Media already loaded online is not torn down when connectivity
drops, and re-hydrating it after reconnect is explicitly not required.

`prksBindPersonOfflineState()` settles all of that live. Because the Person
editor lives in the shared right panel, its portion only runs when
`prksRightPanelOwnedBy()` says this context owns that panel — a background
Person tab must never disable or rewrite another tab's panel. An editor open
when connectivity drops keeps its unsaved draft with only its mutating controls
inert (**Cancel stays live**). `openModal('person-modal')` carries **no**
connectivity guard: creating a Person is durable-first under an id this device
mints, so the modal opens and saves with or without a server, and
`person-template-modal` never had one because it only edits an unsaved local
draft. What can still be refused is an **unknown base** — a profile this device
has never read has no revision to measure an edit against — which is a
different refusal from "no connection".
