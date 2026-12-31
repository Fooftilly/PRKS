# Local-first rollout: what is durable, and what still needs a server

A running status of the "one path online and offline" work. `docs/local-first-sync.md`
is the design; this is the score.

A family counts as **durable** only when it is written to `prks-local-v2:<scope>` before
success is shown, survives a reload, composes with other pending state, has
explicit conflict and dependency semantics, reconciles every affected
projection, and is proven by focused E2E coverage.

## Durable today

| Domain | Operations | Notes |
| --- | --- | --- |
| Work tags | `ADD_WORK_TAG`, `REMOVE_WORK_TAG` | element conflict unit `(work, tag)` |
| Tag vocabulary | `CREATE_TAG`, `SET_TAG_FIELD`, `DELETE_TAG`, `MERGE_TAG` | client-minted `T-` id; name and color each have a revision; deletion is a tombstone; merge is an identity transform (null base; refuse while source is named in the queue) |
| Work creation (video) | `CREATE_WORK` | client-minted `W-` id; any known video site; PDF binary stays online-only |
| Work deletion | `DELETE_WORK` | destruction; cascade like the ordinary DELETE; absence is convergence |
| Work opens | `MARK_WORK_OPENED` | coalesced per Work |
| Work metadata | `SET_WORK_METADATA_FIELD` | per-field conflict unit |
| Work source | `SET_WORK_SOURCE` | aggregate: provider + id + url are one decision |
| Work-Person roles | `ADD_WORK_PERSON_ROLE`, `REMOVE_WORK_PERSON_ROLE`, `SET_WORK_PERSON_ROLE_CREDIT` | element conflict unit `(work, person, role)` |
| Person creation | `CREATE_PERSON` | client-minted `P-` id |
| Person profile | `SET_PERSON_METADATA_FIELD` | per-field; acknowledged/effective/draft kept apart |
| Person Groups | `CREATE_PERSON_GROUP`, `SET_PERSON_GROUP_FIELD`, `ADD_PERSON_GROUP_MEMBER`, `REMOVE_PERSON_GROUP_MEMBER`, `DELETE_PERSON_GROUP` | four shapes over one entity; deletion is a tombstone |
| Person deletion | `DELETE_PERSON` | tombstone; a Person credited on a file stays protected |
| Folders | `CREATE_FOLDER`, `SET_FOLDER_FIELD`, `DELETE_FOLDER`, `SET_WORK_FOLDER`, `ADD_FOLDER_TAG`, `REMOVE_FOLDER_TAG` | moving is a field; a Work's folder is a scalar on the Work; folder tags mirror Work tags `(folder, tag)` |
| Positions | `CREATE_POSITION`, `SET_POSITION_FIELD`, `DELETE_POSITION` | two INDEPENDENT fields; deletion refused while an Argument targets it |
| Arguments / Stances | `CREATE_ARGUMENT`, `SET_ARGUMENT_FIELD`, `SET_ARGUMENT_SOURCES`, `SET_ARGUMENT_TARGETS`, `DELETE_ARGUMENT` | permanent `A-` id; construction atomically includes initial sources/targets; later sources and targets are separate ordered aggregates |
| Concepts | `CREATE_CONCEPT`, `SET_CONCEPT_FIELD`, `SET_CONCEPT_IDENTITY`, `SET_CONCEPT_PARENTS`, `DELETE_CONCEPT` | name+aliases are one aggregate; the parent set is another |
| Playlists | `CREATE_PLAYLIST`, `SET_PLAYLIST_FIELD`, `REORDER_PLAYLIST_ITEMS`, `DELETE_PLAYLIST`, `SET_WORK_PLAYLIST` | the order is one aggregate; a Work's playlist is a scalar on the Work; detail page offers Delete playlist |
| Research Projects | `CREATE_PROJECT`, `SET_PROJECT_FIELDS`, `DELETE_PROJECT`, `CREATE_PROJECT_QUESTION`, `SET_PROJECT_QUESTION_FIELDS`, `MOVE_PROJECT_QUESTION`, `DELETE_PROJECT_QUESTION`, `CREATE_PROJECT_LINK`, `SET_PROJECT_LINK_FIELDS`, `MOVE_PROJECT_LINK`, `DELETE_PROJECT_LINK` | each Project, question and link is one aggregate on its own revision; a move names its neighbour and has no base; client-minted `RP-`, `RQ-`, `RL-` ids; an open editor's unsaved text is kept in editor recovery storage (`project-record`) |
| Work notes | `SET_WORK_RESEARCH_NOTE`, `SET_WORK_PRIVATE_NOTE` | independent whole-document aggregates; Research ACK fences Concept/Argument/Graph when the body changed or the revision advanced past the observed base; Private ACK does not; a Research Note another tab sent reaches the writing tab as a relayed ACK |
| Passages | `CREATE_PASSAGE`, `SET_PASSAGE_FIELDS`, `DELETE_PASSAGE` | captured from a PDF text selection, listed, renamed and deleted in the Work panel; a capture is immutable, `title` is its one revisioned field; a Work's cached list shows waiting captures, titles and deletions |
| PDF annotations | `CREATE_PDF_ANNOTATION`, `SET_PDF_ANNOTATION`, `DELETE_PDF_ANNOTATION` | per-annotation aggregate on already-available PDFs; PDF bytes never in the durable queue; offline edits require cached `prks-pdf-v3:<scope>:<epoch>` bytes + acknowledged annotation base that the viewer shows with the pending edits + durable store; materialization may lag (`ANNOTATION_MATERIALIZATION_STALE`); a PDF save re-reads the cached Work it dropped; after a replacement elsewhere, markup is read-only until the reader opens the new document, which waits for an unrecorded edit or an unsaved comment |

## What one overnight pass added

Person profile editing completed (acknowledged/effective/draft kept apart, and
only what the session changed is sent), then Person Groups, Person deletion, the
Tag vocabulary, Folders and Playlists. Six families' worth of surfaces moved off
the network, and the gate stayed green between each.

Playlists were the first family whose central decision is an AGGREGATE. An order
is not a collection of racing positions: two devices that each dragged one video
produced two whole orders, and merging them index by index would arrive at a
third that neither of them chose. One revision covers the structure, a second
drag on the same device replaces the first, and a second device's drag conflicts
so the user decides.

Four product defects surfaced along the way and were fixed where they lived,
not worked around:

* a Person-profile save measured its edit against the record on SCREEN, which
  is already overlaid, so editing a field back to the server's value left a
  pending operation asking for a value nobody changed;
* a Tag-creation refusal (`NAME_TAKEN`) was not recognized as a terminal answer
  and would have retried forever;
* a pending group rename never reached the group chips on a Person's page;
* a folder bookkeeping refresh ran on the Work route's paint path, and its late
  completion could replace the panel from a background tab.

## Still connection-required

Everything below still calls a canonical endpoint and is disabled or refused
while PRKS is unreachable. The list is the honest scope of what still needs
the server — not a claim that the rest of PRKS is read-only offline.

### Deliberately server-bound, and expected to stay so

* **Backup and restore**, **performance diagnostics**, **PDF reindex and
  linearization**, **Processing Files scanning and import**, and server settings
  that only make sense as server state. These are host operations, not content.
* **New PDF binary ingestion.** Creating a PDF Work requires transferring the
  binary. Doing that durably needs a complete design for Blob storage separate
  from the disposable cache, quota failure, browser-restart recovery, ownership
  and lifetime, large-file behaviour, acknowledgement, cleanup after ACK or
  discard, and duplicate/retry semantics. Until that design exists, this is an
  intentional binary boundary rather than an oversight. Annotation *metadata*
  on a PDF that is already on this device is durable (see table above); only
  bringing a new PDF binary into the library stays connection-required.
* **Saved Views and global Search.** Live execute is `/api/search` (FTS, tags,
  PDF text index). Offline routes refuse explicitly; CRUD is guarded. Do not
  approximate search over browse cards.
* **Tag aliases.** Add/remove alternate Tag names stays server-backed; guarded
  offline. A rename is `SET_TAG_FIELD`; the identity transform is `MERGE_TAG`.
* **Formatted citations and citation export (#41).** `POST /api/citations`
  serves the Work panel citation, the selection bar's Cite… sheet (copy a
  bibliography or BibTeX, download .bib or CSL-JSON) and reads the saved
  record, so each shows a plain "needs a connection to PRKS" message while
  PRKS is unreachable. The Library citation style is a server setting. A Work's
  own `citation_style` is a synced metadata field like the others, so changing
  it offline is durable.
* **Imported citation styles (#41).** `/api/citation-styles` (import, list,
  read, delete a Library's own `.csl` styles) is connection-required and Library
  administration. A Work may name an imported style offline (the id is checked
  by shape only); a style that is gone, or not listed yet, is cited in the
  Library's style.
* **BibTeX and RIS import (#1597).** `POST /api/works/import-preview` and
  `POST /api/works/import` read the file on the server and create the chosen
  Works in one transaction, so import needs a connection to PRKS. Each import
  is a keyed request (`PRKS-Request-Key`). When the answer is lost, the review
  keeps the choice and retries with the same key; the server answers the first
  import's Works and creates nothing.
* **DOI and ISBN lookup (#1597).** `POST /api/works/lookup` asks Crossref or
  Open Library from the server, so Look up needs a connection to PRKS. It
  changes only the open form; the form's own save is the write.
* **Publishers vocabulary.** `#/publishers` create/delete/aliases are
  connection-required; the route refuses offline.
* **Merging one file into another (#1596).** The **Merge into…** dialog
  (Work detail, and an imported upload's duplicate warning) reads
  `POST /api/works/:id/merge-preview` and then calls
  `POST /api/works/:id/merge` with the preview's `plan_token`. Both need a
  connection. The browser has no durable `MERGE_WORKS` family yet. After a
  merge, every pending operation that names the merged file is refused
  `WORK_MERGED` once, for every family. A refused edit becomes a conflict,
  and operations that depend on it are blocked. Sync diagnostics say that
  the file was merged, link the file that was kept, and copy the whole
  refused change. The user reviews the conflict there and can discard it;
  a discard asks first. A refused open event is discarded automatically.
  It is stored as acknowledged, not as a conflict, so it has no link and
  no copy controls. Diagnostics only counts the open events dropped this
  session. A flow that reapplies the change to the kept file
  against its current revision (§14.2) is not built yet (#1616), so the
  user reapplies it by hand. A refusal for a file merged on another device
  also drops what this device cached of both files.
* **Merging one Person into another (#807).** The Person profile's
  **Merge into…** dialog reads `POST /api/persons/:id/merge-preview` and
  then calls `POST /api/persons/:id/merge` with the preview's `plan_token`.
  Both need a connection. After a merge, every pending operation that names
  the merged Person is refused `PERSON_MERGED` once. It becomes a conflict
  that links the Person kept, and operations that depend on it are blocked.
  The user reapplies the change there by hand. A link to the merged Person
  opens the Person kept.
* **Bulk Organize.** `POST /api/works/bulk` (status / folder / tags) stays
  server-backed and guarded; per-Work durable paths cover the same decisions
  one file at a time.
* **Download PDF (#2247).** `GET /api/works/:id/pdf-copy`,
  `GET /api/works/:id/pdf-details` and `GET /api/works/:id/pdf-original` need a connection. The browser does not
  cache the files they answer.
* **PDF page labels (#446).** `GET /api/works/:id/page-labels` and
  `PUT /api/works/:id/page-labels` need a connection. The browser does not
  cache labels. A Work opened while PRKS is unreachable shows PDF page
  positions. An open reader keeps the labels it read until the Work is
  opened again, or until it opens a document that replaced the PDF; it then
  reads them again. While PRKS is unreachable, the **Page numbering** dialog
  shows "Page numbering needs a connection to PRKS." and saves nothing. A
  save drops the cached Work and reads it again, and stales the browse,
  Folder, People and Person Group projections. The server writes the
  numbering into the PDF after the save answers, so a row that is read
  again before that write holds the earlier file version and file size
  until its next online read. Vitest covers these paths; no offline E2E does.

* **Pictures of a source (#2371).** The arrangement of the pages
  (`PUT /api/works/:id/pages`), a marked region
  (`PUT` and `DELETE /api/assets/:id/regions/:region_id`) and the
  transcription of a page (`GET /api/works/:id/transcriptions`,
  `PUT /api/assets/:id/transcription`) need a connection to PRKS. The browser
  queues none of them.
* **Pages at a library and tours (#2373).** Adding or changing a manifest
  (`POST /api/works/iiif-source`, `PUT /api/works/:id/iiif-source`), a search in
  its texts and a copy of a page in PRKS need a connection to PRKS. So do the
  save and the delete of a tour (`/api/works/:id/tours/:tour_id`).

### Not yet durable, no known blocker

_(none)_

### Implemented, but with no control in the app

_(none — `DELETE_PLAYLIST` is offered from Playlist detail via Delete playlist.)_

## Standing invariants the rollout must not trade away

1. Durable before success is shown. Save creates the intent and updates
   effective local state; the network is subsequent work.
2. The acknowledged cache never holds an optimistic value.
3. One semantic user decision is one operation and one conflict unit.
4. Construction is not mutation: a created entity has not "changed".
5. An envelope that may have been sent is never rewritten.
6. Unknown durable state is never "empty"; a cache miss is not valid empty data.
7. Reconciliation patches what it holds the value for and invalidates only what
   it cannot patch.
8. Every refusal is named per family. "Needs a decision" with no reason is a
   stranded user.
