# Research Projects

A Research Project records why you research: an inquiry, its questions and
open problems, and the research records it uses. A Project is not a Folder.
Folders organize library material; Projects organize inquiry.

The model fits humanities, philosophy, history, literary studies, law and
empirical work. It does not require a method. A Project does not need
hypotheses, screening stages or variables, and it is not a task manager.

## Model

Schema: `backend/db/schema/180_research_projects.sql`.
Domain: `backend/domain/projects/`. Routes: `backend/api/projects.py`.

### Project

| Field | Meaning |
| --- | --- |
| `title` | One line, 1 to 240 characters. Required. |
| `purpose` | Why the inquiry exists. Optional. |
| `description` | Longer Markdown text. Optional. |
| `scope` | Boundaries of the inquiry: period, corpus, jurisdiction, population. Optional. |
| `state` | `active`, `paused`, `completed` or `archived`. |

A Project is Library-scoped. Every row has `library_id` and row-level
security.

### Questions and open problems

A question has a `kind`:

- `question`: a research question, for example "What does Aristotle mean by
  voluntary action in NE III?".
- `open_problem`: the researcher's claim that something is unresolved or
  missing (a research gap). PRKS records the claim and its evidence. PRKS
  never asserts that the gap exists. The UI labels it "Your claim".

A question has one of four states: `open`, `partly_answered`, `resolved`,
`deferred`. `resolution` holds the researcher's account of the answer, or why
the question waits. An `answer` link names where the answer is.

A question can have a parent in the same Project (a subquestion). The parent
chain is acyclic. Deleting a question deletes its subquestions and their
links. `order_index` orders the Project's questions as one list. A reorder
changes the order of the questions under one parent (`parent_question_id`,
null for the top level), or of those of one `kind` there. It names the new order and that list as the client
showed it (`base_question_ids`). When the current list is neither, the
server refuses with `order_changed` (409), so a stale view never undoes a
move or a change of parent made elsewhere. The reordered questions keep the
places they hold in the Project's list.

### Links

A link refers to exactly one record by id: a Work, a Person, a Concept, a
Position, an Argument or Stance, a Passage, a Note, or a question (in any Project).
A link never holds a copy of the record. The detail read shows the record's
current label.

A Passage link is evidence at a place in a source. Its label is the
Passage's title, else the start of its quote. Its `target.passage` gives the
quote, the Work and its title, the Asset, and the captured pages and page
labels, and whether the file still holds the document of the Passage
(`asset_state`, `source_sha256`, `source_state`). `asset_primary` tells
whether the Work opens that file. After a Work merge, a Passage can stay on
a file that the Work does not open. A Passage link takes no
`locator`: the Passage is the place. The
reading of the Passage is the link's `note`, never a field of the Passage,
so one Passage can be evidence for many questions with a reading for each.
In the research graph, a Passage link joins the Project to the Passage's
Work.

The Project page shows the quote of a titled Passage under its title. **Go to
page** opens the Work and shows the Passage's first page once the reader
proves that it shows the Passage's document (`prksOpenPassagePage`). The
jump belongs to the focused pane and to that navigation: a refused or later
navigation drops it, and no other pane takes it. A link has no Go to page
when the file was replaced, is in the trash, or is not the file that the
Work opens. A queued link has no Go to page until the server answers.

**Add to Project** in the selection menu of the reader asks for a Research
Project, then queues the capture and a Project-level `related` link to it
in one write: when the device refuses either, it queues neither. The link
waits for the capture, so both work without a connection. Without a
choice nothing is saved. When the Projects cannot be read and the device
knows none, the reader says so and keeps the selection.

A link moves from a Passage to a Passage that corrects it
(`MOVE_PROJECT_LINK`, chosen in the Work panel). It keeps its id, role,
question, locator and note. The server refuses any other Passage
(`not_a_correction`) and a move onto a link the Project already holds
(`duplicate_link`). A refused move fails the link edits queued after it. The
delete confirmation of a Passage counts a link that a waiting move takes
away: the link stays on the Passage until the server answers the move.

- A link without `question_id` is a Project-level association. Its role is
  always `related`.
- A question's link has a role: `related`, `supports` (supporting evidence),
  `contrary` (contrary evidence) or `answer`.
- `note` is the researcher's reading of the record. It stays separate from
  the record, so an interpretation is never shown as a fact of the source.
- `locator` is the pages or section of a linked Work.

One Project holds one link per (question, role, record, locator). Adding the
same link again with no note, or with the note it has, changes nothing. Adding
it again with another note is refused (`duplicate_link`).

When a record is deleted, its links are deleted. When a Work or Person is
merged, its links move to the record that is kept. Equal links collapse into
one. When the moved link has a note the kept link does not have, the kept
link gets it: appended to its own note, or as its note when it has none. An
equal note is not repeated. A merge whose
joined note would pass the note limit is refused
(`MERGE_LINK_NOTE_TOO_LONG`). The refusal names the Project (`project_id`)
and the two links (`link_ids`) whose notes would join. The merge preview's token covers the revision
of each moved link and of the kept link it collapses into, so an edit of
either after the preview refuses the merge (`MERGE_PLAN_CHANGED`). Deleting a Project deletes its questions and
links, never a record.

## Concurrency and outcomes

- Creates (Project, question) are keyed requests (`PRKS-Request-Key`). A
  question create answers the new question only, because the request ledger
  keeps the answer for a replay. The client reads the Project again.
- A Project, question or link edit sends `base_revision` and the fields that
  changed. A stale revision is `409 revision_conflict`. A merge that changes
  a link advances its revision.
- Every structural write holds the Project row first. A link add runs
  SERIALIZABLE, because the Work and Person merges read links as a set
  (`docs/postgresql-architecture.md` §7.1).

## Interface

- `#/projects` lists Projects with their state and counts. `#/projects/<id>`
  shows one Project. The sidebar item sits above People.
- The Vue feature is `frontend-app/src/features/projects/`. It reads through
  TanStack Query (`prksQueryKeys.projects`) over the offline entity cache, and
  shows each read with the pending operations applied (`records.ts`).
- Every write is a durable operation (`window.prksSync.store`). The page shows
  it at once and the queue sends it. Each sync event refreshes the Projects
  domain.
- An editor that is open when its record changes elsewhere shows "Saved in
  another place" and keeps the typed text.
- A change the server refused is listed on the Project page with the typed
  text. The user applies it again on the current values, copies the text, or
  discards it. The Projects list names a refused creation or deletion.
- Both routes open offline from the cache. The coordinator reads the Project
  title for the tab through `prksReadProjectTitle`.
- The command palette finds a Project by its title. It reads
  `window.prksProjectRecords`: the cached list with the pending operations
  applied, so a Project made offline is found before it syncs. The palette
  reads again after each Project change. A list with no server answer and no
  cached copy rejects with `ProjectCatalogUnavailable`: the palette reports
  the failed read and still matches the Projects made on this device. A
  pending queue that cannot be read rejects the same way with the Projects
  as read: an unread queue does not prove that nothing waits. When the
  queue reads again, the change listeners hear an empty list: the palette
  reads again and no Project tab does.
- Global search (`/api/search`) covers Works only and feeds Saved Views. It
  does not list Projects.
- The Research Graph shows Projects as an optional layer
  (`GET /api/projects/graph`, `backend/domain/projects/graph.py`). A Project
  is a node. One `project_link` edge joins it to each linked Work, Person,
  Concept, Position or Argument, with the roles and the count of the links.
  A link to a question is no edge. The page merges the layer into the graph
  snapshot (`prksWithProjectsGraphLayer`) and shows it with the Research
  Projects filter. A record that only the layer holds shows with that
  filter alone: the filter of its own type does not hide it. The filter is
  off by default. It starts on when the graph opens on a Project or on a
  record that only the layer holds. The layer is
  cached as `research-graph-projects` / `snapshot`. A Project operation that
  changes a node or an edge, and each change to a linked record that its
  node shows (label, kind, a Work's document type), drops the cached layer.
  The layer holds no pending Project operation: a Project made offline is in
  the graph after it syncs. Pending field and name edits of the linked
  records apply to the merged graph, so a Work that only a Project brings
  shows its queued title. Pending Work-Person links apply to the graph
  without the layer: such a Work adds no Person. A graph with a cached
  layer reports cached data, as old as its oldest cached part.
- A Saved View stores a Work search. A Project does not link to a Saved View:
  the link between a saved search and a Project belongs to the discovery
  trail (#59), with its include and dismiss decisions.
- The coordinator owns the tab titles (`prksWatchProjectTitles` in
  `navigation.js`). The records service names the Projects that changed
  (`onChange`): a Project whose queued operations changed, or whose change
  the server acknowledged, here or in another tab. The operations that a
  session finds in its queue are no change. The coordinator reads the
  title of each such Project that a tab shows, parked tabs included. An
  acknowledgement of another family and a queue notice name no Project and
  cause no request. Each read of a Project also gives its title (`onTitle`):
  the coordinator names that Project's tabs from it and reads nothing, so a
  restored workspace does not load its parked Projects, and a Project that
  loads after a failed read takes its title again. The tabs and the document
  (when Main shows the Project) are named by `prksRetitleRecordRoute`. A
  Project that is gone titles its tabs "Research Project not found.". A read
  with no answer leaves the titles as they are.
- The palette keeps a failed read per source. A source that reads again
  clears its own failure while the palette stays open.
- The link picker lists Works and People through the offline readers
  (`prksOfflineWorksBrowseFetch`, `prksOfflinePeopleFetch`). Without a
  connection it lists the records this device holds. A catalog the device
  cannot read lists nothing.
- Link and evidence buttons open the Link records window
  (`LinkRecordsForm.vue`) over Works, People, Concepts, Positions, Arguments
  and the Project's own questions. A Project-level link is `related`; an open
  problem offers Supporting and Contrary. The window links the chosen records
  one after the other and names each one that was refused.
- Concept, Position, Argument and Person pages and the Work panel show
  "In Research Projects" from `/api/projects/references`, with pending link
  changes applied. Offline the section shows the cached answer. It stays
  hidden when no answer is available.

## Local-first status

Projects, questions and links are durable local-first records
(*Research Projects (3K)* in `docs/local-first-sync.md`). The browser sends
ten sync operations and calls no write route. The HTTP write routes stay for
API clients; both paths name the same `revision`. A stale HTTP edit
conflicts. A stale sync edit conflicts only when a submitted field differs
from the stored value; otherwise it acknowledges `changed: false`. A move
(`MOVE_PROJECT_QUESTION`) puts one question after another of its list and
needs no base.

An open editor keeps its unsaved text in the browser's editor recovery
storage (kind `project-record`, `features/projects/drafts.ts`). The draft
goes when the editor saves, cancels or the researcher confirms leaving. A
Save that has not ended when the page closes keeps its draft until the queue
holds the change; a failed queue write leaves the draft stored, and each
page of the Project open in the same tab lists it at once. A page in another
tab lists it on its next load. After a
reload, a closed tab or a crash, the Project page lists the text under
"Unsaved text from an earlier session": Continue editing opens the form on
the current values with the text typed in. Copy text and Discard are always
offered, also when the Project cannot be read. A draft is dropped when a queued operation of this
device sets every changed field to the draft's value. It is also dropped when
the server's own answer to this page holds those values and no queued
operation changes them. The page reads the durable queue again before it
drops a draft: a new page has not read the queue yet, and another tab can
replace a waiting Save. A cached copy does not drop a draft on any revision:
the draft can reverse a queued change that the server refused. For the same
reason, every recovered field stays a change of the resumed draft until a
Save or a Cancel, also while the shown copy holds the same text. The comparison
uses the value the durable queue would store (`projectFieldReading`) for the
text as the editor sends it, not another whitespace rule. Text typed before a Library restore is shown for
copying only and is never dropped as saved. The same applies to a draft
whose last edit was too large for the emergency copy: the page shows the
older stored text and says that the last edit is missing. An editor does not
open on a draft while the deletion of its record is being queued.
The draft keeps the values its changes were typed on. Continue editing shows
the value saved elsewhere under each field that the draft changed and that
changed since, as an open editor does. The list names every changed field,
also a changed state or role and a cleared text field. A draft that
Continue editing cannot take stays listed, and so does a draft whose Discard
the browser storage refused.

## Backup and restore

The three tables are Library content (`backend/domain/maintenance/tables.py`).
A backup carries them; a restore brings them back.

## Boundaries

These features build on Projects. They do not change the core model.

- **Writing Projects (#51).** A Writing Project is an output. One Research
  Project can have many outputs. A Writing Project can use questions, links
  and records from one or more Research Projects by id. A Research Project
  never needs a Writing Project.
- **Structured Research Schemas (#316).** Comparison tables and schema
  fields attach to a Project as optional dimensions in their own tables.
  Templates preconfigure questions or dimensions; they never fork the model.
- **Research Tasks (#142).** Tasks are actionable follow-ups. A task may link
  to a Project or a question. Projects do not hold tasks, due dates or
  priorities.
- **Passages (#50).** A Passage is a link target. Synthesis across
  Passages belongs to Writing Projects.
- **Discovery and research trail (#59).** A saved search or discovery run
  links to a Project in its own table, with its include and dismiss decisions.
- **Snapshots (#57).** A research snapshot is an immutable record of a
  Project at one time. It refers to record ids and stores frozen labels. It
  is not a backup.
- **Multi-user (#310).** Editing a Project needs `EDIT_LIBRARY`; reading needs
  `READ_LIBRARY`. Per-Project permissions come with shared Libraries.
