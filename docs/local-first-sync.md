# PRKS local-first synchronization

PRKS has one semantic-operation protocol and several families on it:

| Family | Milestone | Shape |
| --- | --- | --- |
| `ADD_WORK_TAG` / `REMOVE_WORK_TAG` | 2B | Revisioned relationship. Two devices can genuinely disagree, so conflicts are real and the user resolves them. |
| `MARK_WORK_OPENED` | 2C | Max-register over normalized event time. Two devices cannot disagree, so there is no conflict and none is offered. |
| `SET_WORK_METADATA_FIELD` | 2D–2J, 2M | Revisioned scalar, scoped to one FIELD. Devices disagree per field, so conflicts are real but narrow. |
| `SET_WORK_SOURCE` | 2O | Revisioned aggregate. `source_kind`, `provider`, `provider_id` and `source_url` are one identity, so they share one revision and one conflict. |
| `ADD_WORK_PERSON_ROLE` / `REMOVE_WORK_PERSON_ROLE` / `SET_WORK_PERSON_ROLE_CREDIT` | 3A | Revisioned element. The unit is `(work, person, role_type)`, present with a credit override or absent; `order_index` is not identity. |
| `CREATE_PERSON` | 3B | Construction. Client-generated collision-resistant id; `depends_on` lets a later role link wait until this Person exists. |
| `SET_PERSON_METADATA_FIELD` | 3C | Editing an existing Person, one FIELD at a time. Scope `person-field/[person_id, field]`. |

All of them commit to durable browser storage before the UI acts on them, survive
reloads and offline periods, and synchronize idempotently on reconnect. Other
mutations still require the server.

**Server storage.** The server applies every family on PostgreSQL
(`backend/sync/`: the ledger in `protocol.py`, one handler per family in
`handlers/`) with the per-family rules in `backend/domain/<area>/*_rules.py`.
`docs/postgresql-architecture.md` §7 is authoritative for how state is stored;
a `*_on_conn` helper named below is the rule the PostgreSQL handler keeps.

The second family exists to prove the protocol is a protocol. Its semantics are
deliberately unlike the first -- no concurrency control, no conflict UI, a
different result set, and a different failure posture -- so anything the two
share had to become generic rather than Work-Tag-shaped.

The third exists to decide **conflict granularity**, which every later family
inherits. A Work is not the unit: two devices editing `doi` and `isbn` on the
same Work have not disagreed about anything, and one Work-level revision would
tell them they had -- demanding a resolution for a collision that never
happened. So the scope is the field, and one conflicting field leaves the other
six editable.

`SET_WORK_SOURCE` exists because identity is not a field. Three field-scoped
writes would let two ordinary edits reach "the stored URL names video B while
the viewer plays video A", and would ask the user to resolve one decision three
times.

Work–Person roles exist because a relationship is an **element**, not an ordered
aggregate of everyone on the Work. Independent links cannot produce an invalid
author order, and two devices editing different people on the same Work have
not disagreed. Construction (`insert_initial_role`) is revision 0; mutation
(`set_role_state`) is the one write boundary ordinary HTTP and durable
operations both use.

## Layers

| Layer | Owns |
| --- | --- |
| `backend/sync/envelope.py` | Envelope normalization, request hashing, the registry of accepted operations |
| `backend/sync/protocol.py` | The ledger, OP_ID_REUSE, exact replay, dependencies, one transaction, dispatch to `backend/sync/handlers/` |
| `backend/domain/organization/work_tag_rules.py` | Relationship revisions, Tag lifecycle, tag-options, ADD/REMOVE handler |
| `backend/domain/works/open_rules.py` | `last_opened_at` max-register, skew policy, MARK_WORK_OPENED handler |
| `backend/domain/works/metadata_rules.py` | The synchronized field registry, per-field revisions, SET_WORK_METADATA_FIELD handler |
| `backend/domain/works/source_rules.py` | Source-identity aggregate, SET_WORK_SOURCE handler (video addresses: `video_sites.py`) |
| `backend/domain/people/role_rules.py` | Role-element revisions, credit validation, ADD/REMOVE/CREDIT handler |
| `backend/domain/people/person_rules.py` | CREATE_PERSON handler, shared Person-field contract |
| `backend/domain/entity_ids.py` | Collision-resistant `{prefix}-` + 32 hex ids; legacy 8-hex still valid |
| `frontend/js/sync-runtime.js` | Transport, claiming, backoff, locks, replay, status transitions, retirement |
| `frontend/js/work-tag-state.js` | Work-Tag overlay and sync handler |
| `frontend/js/work-open-state.js` | Recent overlay, acknowledged merge, sync handler |
| `frontend/js/work-metadata-state.js` | Field projection, field overlay, dirty-field diff, sync handler |
| `frontend/js/work-metadata-editor.js` | The bibliographic group's save and per-field conflict UI |
| `frontend/js/work-source-state.js` | Source overlay, codec, sync handler |
| `frontend/js/work-source-editor.js` | Video-source save and conflict UI |
| `frontend/js/work-role-state.js` | Role overlay, credit composition, sync handler |
| `frontend/js/work-role-editor.js` | Work–Person linking, unlinking, credit editing |
| `frontend/js/person-state.js` | Pending Person overlay, CREATE_PERSON handler |
| `frontend/js/sync-diagnostics.js` | Settings -> Diagnostics, for every family |

A client handler answers three response questions: `isResult` (is this
a well-formed answer for this operation), `reconcile` (apply an acknowledgement
to the disposable cache), `terminal` (`{conflict}` for an outcome the user
resolves, `{discard}` for one with no resolution worth offering). A family
with additional send-ordering requirements may also declare a **read-only**
`readyToSend(op, byId)` predicate. The coordinator checks successful hard
`depends_on` prerequisites first, then calls this optional predicate against
the current operation snapshot on each drain. `false` delays that send; the
callback must not mutate the queue or initiate transport. This accommodates
ordering barriers that do **not** require a dependent operation to succeed
(for example, a Group child creation that may be cancelled or refused).
The coordinator names no family: adding one is a registration.

An undo is an ordinary change that starts inside `store.asUndo()`, which marks
its row with `local_context.undo`. The server does not know the difference. The
base revision is the one of the change it takes back, so the server refuses it
when somebody changed the value later. The coordinator drops a refused undo and
emits `undoRefused` instead of making a conflict: the newer value stays, and
the message after the undo counts it. When the undo brings back an earlier change
of the user that still waits, that change stays an ordinary one: a refusal of it
is a conflict.

The transaction that writes an undo first reads the queue again (`holds`). When
another tab changed that queue entry since, nothing is written and the undo is
measured again, so it never replaces a newer change.

An undo of a change that was never sent only takes that change out of the queue
when the server has a newer value, and the message counts it as kept. An earlier
waiting change comes back on the base it was made on, so the server reports the
conflict.

## Storage and ownership

- **Every store is per account** (#629, `docs/postgresql-architecture.md`
  §10.3). `frontend/js/browser-scope.js` reads `GET /api/session` once per
  page; the scope `(instance_id, library_id, user_id)` names each store
  `<base>:<instance>.<library>.<user>` (written `<scope>` below), so a page
  never opens another account's queue, cache or PDF cache, and another
  account's pending rows wait in their own database until that account signs
  in here again. It fails closed: only a 200 session gives a scope. A server
  that cannot be reached (network error, 502/503/504) reuses the last
  confirmed scope, recorded in `prks-browser-scope-v1` (ids only), only when
  that account's device record says trusted, so an offline reload on a trusted
  device still opens that account's data and a shared device opens none
  (see below for its layouts); any other answer (401, 403,
  404, a malformed body) gives no scope and forgets the record. The read
  goes through the request coordinator, never deduplicated, and is bounded
  (10 s): past the deadline it counts as unreachable and its late answer is
  dropped without touching the record. Without a scope the queue refuses
  every write and the cache is unavailable. Every Library store (queue,
  cache, PDFs, recovery) has a per-scope name. Two databases of this sync subsystem
  have fixed names and hold no Library data: the scope pointer
  `prks-browser-scope-v1` (above: scope ids, epoch, sign-out state and the
  service worker's page bindings, shared by every account in this browser),
  and the feature probe. At page load, before sign-in, the probe
  (`prksIndexedDBUsable`) opens an empty `prks-feature-probe` and deletes
  it at once; nothing reads it. Workspace layouts are outside this
  subsystem (`workspace-persistence.js`) but follow the same scope: the
  autosave `prks.workspace.v1:<scope>`, its link
  `prks.workspace.active.v1:<scope>`, the closed-page changes
  `prks.workspace.unsaved.v1:<scope>:<page>:<n>`, the named workspaces in
  `prks-workspaces-v1:<scope>` and the channel `prks-workspaces:<scope>`.
  At load the module names them from the last confirmed scope
  (`prks.scope.v1`, a copy of the record's scope key that changes only
  when a record write succeeds), and writes nothing until the session read confirms
  that scope; another account or no session drops the restored layout.
- **Managed PDFs per tab.** Each page tells the service worker which scope
  it is bound to (`prks-scope-bind`); the worker keeps one binding per
  client in `prks-browser-scope-v1` and serves or stores a page's PDFs only
  in that page's own `prks-pdf-v3:<scope>:<epoch>` (the epoch it loaded
  under). A retired page gets no cache.
  A live page that has not bound yet waits briefly for its binding and
  never borrows another scope; a dedicated worker gets the last confirmed
  scope only when every live page is bound to it; otherwise the network
  only. Bytes enter a cache only while the session is still that cache's
  scope: a network GET checks `/api/session` before and after the fetch,
  and a post-save install (which must name the sender's own bound cache)
  checks it before the put. Without that confirmation (another account
  signed in, expiry, offline) the bytes are served or kept by the page but
  never cached. Offline reads of bytes already cached are unchanged.
  A note figure's saved copy (`/api/remote-images?…&figure=1`, #1351) uses
  the same cache and the same checks; only a saved copy (one with an `ETag`)
  is stored, a 404 drops it, and a Work thumbnail is never cached. The
  server saves a copy only for a request the browser marks
  `Sec-Fetch-Site: same-origin`; the worker passes the page's own image
  request through, so the figure load keeps that mark.
- **Auth hold.** The page re-reads the session
  (`prksBrowserScope.verify()`) before each send and on its own lifecycle
  (visible again, focus, online, page show, once a minute while visible), so
  an idle page with an empty queue notices too. The session expired (401,
  no explicit sign-out): delivery holds, rows stay pending, and it retries
  every 30 s; the same account signing in again resumes the page. Every
  401 answer also prompts that session read (`noteUnauthorized()`), and the
  page asks for the sign-in over what it shows (`prksWatchSession`,
  `sign-in.js`). A sign-in is broadcast, so every open page of the account
  resumes; another account's sign-in retires them. Signed
  out on purpose (`prksBrowserScope.signOut()`, in this tab or another):
  the sign-out is broadcast and recorded with the time it took effect, and
  every open page of that account retires. A session answer from a read
  that began before that time (in any tab) never restores the account or
  clears the record; only a session confirmed by a later read does. Every
  change to the last confirmed scope is ordered the same way: a refusal
  or a sign-out keeps its time as a record with no scope, and a refusal or
  a confirmation from a read that began earlier (in any tab) never undoes a
  newer confirmation or refusal, and the page that read it never acts
  on it: it binds no scope from it and retires nothing over it, but reads
  the session again (after three outranked answers in a row it binds
  nothing, or the check counts as unreachable).
  Another account signed in: the page retires. A retired
  page's stores close and refuse reads and writes, the runtime holds for the
  life of the page, nothing is deleted, and a reload binds whoever is signed
  in. A shared device (the default; the sign-in dialog's **Trusted device**
  box records a trusted one, browser-scope.js "Device trust") opens no
  account offline. A page that opened no account because the server did not
  answer its first session read asks again on `online`, on focus and every
  5 seconds, and reloads once when the server answers, so the reload opens
  whoever is signed in. Layouts restore before the session read, so the copy of
  the last confirmed scope carries the device choice: on a shared device a
  page restores that account's layout only in a tab whose session read
  confirmed the account (sessionStorage), and an offline start in a new tab
  shows none. A tab the browser restores after a restart, or a duplicated
  tab, keeps that note. An offline start in such a tab shows the saved tabs until its
  session read fails, then reloads without them (a residual of exception E3
  in `docs/asvs-verification.md`). A start that finds nobody signed in
  removes every shared account's caches and autosaved layout, never its
  queue, recovery copies or saved workspaces (the server has no copy of
  them; they stay in the browser until that account signs in and signs
  out).
  Otherwise only **Sign out and remove this account's data** (Settings >
  Account), which is the only sign-out on a shared device,
  deletes: after the user confirmed the shown counts of queued changes,
  changes kept for review after a restore, recovery copies and saved
  workspaces, and after the
  sign-out retired the scope, `prksRemoveScopeStores` deletes every store of
  that scope (§10.3 of `postgresql-architecture.md`). It counts up the
  scope's removal generation first, so a recovery write that another tab of
  the ended session retries afterwards stores nothing, and that tab deletes
  its own emergency copy once it reads the generation. Work that appeared
  after the question opened, or that could not be read then and is readable
  now, or a shown change or recovery copy whose content changed since, asks
  again first. Admission refusals of a sent operation (401, 403, 400
  `LIBRARY_EPOCH_REQUIRED`, 409 `LIBRARY_EPOCH_CHANGED`) were never
  executed, so they hold the row as pending with the attempt count from
  before the send (a never-sent row stays editable) and are never settled,
  conflicted or retired. `prksSyncDiagnostics()` reports the hold as `held`.
- **Role** (#2293). The page reads the account's role with its session
  (`prksBrowserScope.role()`), keeps it for an offline start, and reads it
  again after any 403. For a Reader the store refuses every new intent
  (`read_only`), and the runtime sends nothing: `holdForRole()` moves the
  waiting operations to the store `restored` with `held_for: 'role'`. They
  return to the queue unaltered only when the user asks (`resumeHeld()`), so
  an operation that was already sent matches the envelope the server knows. An
  acknowledged prerequisite stays in the queue while a held operation names it.
  A refused or discarded prerequisite marks its
  dependents `DEPENDENCY_FAILED` in both stores. A newer Library epoch turns a held operation into one
  kept for review after a restore. An open that waits is dropped. A Reader's
  own opens never enter the queue: the store keeps the last 30 on the device
  (`keepOpenedHere()`) and Recent adds those of its Library epoch to the
  server's list. Recent reads their cards from the server again when it can,
  and forgets the open of a Work that is gone.
- **Library epoch** (#629, §10.4 and §11.4 of `postgresql-architecture.md`).
  The page acts under the epoch its session named when it loaded
  (`prksBrowserScope.pageEpoch()`, recorded with the scope for an offline
  reload); the request coordinator names it on every mutation and reports
  every answer's `PRKS-Library-Epoch` to the scope, which tracks the highest
  seen (`latestEpoch()`). Every queued operation records the page's epoch
  (`library_epoch`) and is sent under it, never under a later one. The
  queue has one epoch (metadata `library_epoch`): once the server names a
  newer one (a session read, an answer's header, or a session read after a
  409 `LIBRARY_EPOCH_CHANGED`), every operation of the older epoch leaves
  the queue, in one transaction, for the review-only `restored` store,
  before anything else is sent. Settings → Diagnostics lists them under
  "Unsent changes from before this library was restored", with Copy text
  and Discard; nothing there is sent, reapplied or deleted on its own. A
  page loaded before the restore keeps naming its old epoch (the server
  refuses its mutations) and records no new change (`library_restored`)
  until a reload.
  Recovery drafts record the page's epoch with their base (`base.epoch`).
  A draft of any other epoch, or one that does not say, is review-only: it
  is never restored, adopted, cleaned up as saved or removed with its
  deleted entity, and Review and Settings → Diagnostics mark it "typed
  before this library was restored" with Copy and Discard. The offline cache
  stamps every envelope with the page's epoch (`libraryEpoch`) and reads
  only its own; the first use under a newer epoch drops the older
  envelopes. A scope that names no epoch has no cache. Writes, deletes and
  kind sweeps read the cache's `library_epoch` in their own transaction: a
  page older than the cache changes nothing there.
  Managed PDFs are cached per epoch too (`prks-pdf-v3:<scope>:<epoch>`),
  since file bytes carry no epoch to filter by. A page binds the worker with
  its epoch and is served only that epoch's cache; a page of a newer epoch
  drops its scope's caches of earlier ones; and bytes enter a cache only
  while `/api/session` names that scope and that epoch, so a page loaded
  before the restore never stores the restored Library's files. The
  per-scope caches of earlier builds (`prks-pdf-v2:<scope>`) are retired.
- `prks-offline-v3:<scope>` remains a disposable cache of acknowledged server data.
- `prks-local-v2:<scope>` holds semantic operations and a random device UUID. Its
  IndexedDB writes request strict durability and resolve only on transaction
  completion. Failures reject; the UI cannot report success on a failed write.
- Clear offline cache never touches durable operations. Without a cached Work
  base, PRKS shows unavailable rather than inventing a complete Work. Pending
  changes remain in Settings → Diagnostics and synchronize when possible.
- `prks-editor-recovery-v2:<scope>` (#466) is browser-local editor draft recovery,
  a separate database per signed-in scope (#629, every recovery name carries
  the scope key; without a scope nothing is stored) and a distinct layer: not server state, not the
  operation queue, not a cache. `frontend/js/editor-recovery.js` (built from
  `frontend-app/src/lifecycle/editor-recovery/`) writes metadata and body in
  one transaction with relaxed durability where supported (a plain readwrite
  transaction otherwise), resolves only on completion, and never claims an
  acknowledgement. Relaxed covers reload, tab close and a browser crash, not
  OS crash or power loss; the operation queue stays the strict boundary.
  Only a lineage's owner page (a fresh `pageInstanceId` per load) writes it;
  generations are monotonic; adoption is compare-and-set. Records are deleted
  only on an exact acknowledgement (same generation, `===` body), proven
  equality, explicit discard or a confirmed Work deletion, never by age.
  A Work delete that is only requested keeps them (it cancels never-sent
  note rows, so a draft can be the only copy if the delete then
  conflicts); its acknowledgement or a never-sent creation folding away,
  both seen by this device, removes both note kinds for that Work (#533).
  The Work stays marked in localStorage (one key per Work,
  `prks.workRecoveryCleanup.v2.<scope>.<workId>`, so tabs never overwrite each
  other's marks) until a later load's retry finds nothing of it left,
  readable or not (a record or emergency key of a newer schema, or a key
  whose read failed or whose only unreadable entries are of a draft kind a
  newer bundle added, keeps the mark; a malformed, older or mismatched key,
  which no bundle can merge, names no Work and is left in place), and no pane
  of that page still shows it: right after the confirmation another tab may
  hold an edit not yet in storage. Other tabs of the scope get the
  acknowledgement only as a relayed notice (see "Relayed acknowledgements"),
  and cleanup never acts on one: it needs the sending tab's own
  acknowledgement, so another tab still holding a draft of that Work keeps
  it until its editor lets go and a later load retries. A later load retries marked
  Works: at most 8 per load, the least recently tried first so none
  starves, each only on the server's own "Work not found"; a Work the
  server holds again keeps its drafts and loses its mark. An inconclusive
  retry (no answer, an owner still live or not proven gone) keeps the
  mark, however often it happens; no mark or draft is dropped for its age
  or count. A Work this device never saw deleted keeps
  its drafts whatever the server answers: the library this origin serves
  now may not be the one they were typed against. This page's note
  sessions that no pane shows give their lineages back first (on a folded
  creation, the deleting pane's own sessions too). Only a lineage whose
  owner is this page without a writer, or a page proven gone (its page
  lock released or its final `pagehide` recorded), is removed, by
  compare-and-set on its owner page, generation and status; a stale
  emergency key's such lineages are tombstoned. A live or unknown owner
  keeps its lineage, because a frozen tab still holding the text looks the
  same: a later retry removes it once that page is proven gone. Without Web
  Locks (LAN) a crashed tab is never proven gone, so its draft and its
  Work's mark stay, costing one probe on the loads that reach it. Such a
  draft is reached in Settings → Diagnostics (#466 slice 5), apart from its
  Work. A discard whose emergency key could not be cleared leaves a bodyless
  tombstone until that key is gone, so the key cannot recreate the draft.
  A draft a merge created from another page's key carries that page's id
  until the key is removed; deleting it meanwhile leaves the same tombstone.
  Settings → Diagnostics (#466 slice 5,
  `lifecycle/editor-recovery/diagnostics.ts`, reached through
  `prksEditorRecovery.diagnostics()`) lists every kind's drafts apart from
  the durable queue and without opening their Work or Folder: stored
  records with entity, kind, time, owner class, completeness, size and
  flags (old, superseded, deleted on this device), records this build
  cannot read (a newer schema or a damaged row), and emergency entries still
  outside IndexedDB (a live or unproven page's key, and keys it cannot
  parse). Listing first runs the ordinary emergency scan, which merges only
  pages proven gone. It never asks the server whether an entity exists
  (#550), and it never restores, enqueues or applies text. View, Copy and
  Download read the text again at that moment and refuse a record whose
  owner page, generation or status changed or that an open editor holds.
  The only write is Discard of a stored record, after a destructive
  confirmation: the record and its owner class are read again, a live owner
  refuses, an unknown owner needs the confirmation that names that risk,
  and the runtime's compare-and-set `discardReviewed` removes it (leaving a
  tombstone when an emergency key still lists it). Unreadable records and
  emergency entries are copy-only and never removed there; nothing is
  removed for its age, size or orphan state. Total size is shown and a
  warning appears above 256 MB.
  Clear offline cache does not touch it. Research Notes is its consumer
  (slice 2): a reload restores the same pane's own draft automatically only
  when the server's acknowledged note is the one it was typed on (or this
  pane's own queued predecessor, #475 rules); every other draft is kept,
  not enqueued and not applied. A recovery commit means recoverable, never
  saved. Slice 3 extends automatic restore to one complete draft from a
  closed tab or another pane of this tab, under the same base and queue
  rules and only when no other lineage is live. A closed tab is proven by
  its lock disappearing or its final-pagehide record in `localStorage`
  (needed on LAN, where Web Locks are absent); a crashed LAN tab stays
  unknown and is review-only. A tab that is already open re-scans when
  another tab's final-pagehide record appears; that record also lets it
  merge a close-time emergency entry written before the closing tab's
  runtime claim settled. A draft that is already the exact body of its own
  queued row, from this pane before a reload or from a closed tab, is
  adopted by the mounting pane, so the next edit continues the lineage
  that queued the row (#1576). A lineage knows a row as its own by the op
  id it recorded, or, when the page went before that, by the exact body
  its save started with; an emergency entry carries the pipeline as well
  as the base. An acknowledgement that arrives before its save call
  settles still advances the lineage's base. Everything else appears in the Notes pane's
  recovery notice and Review dialog, where restoring adopts by
  compare-and-set and reconciling is an explicit confirmed replace; nothing
  is enqueued until the user chooses. Review's Restore and Replace pass the
  same checks as the automatic restore (#490): Restore needs a base proven
  one server snapshot, and both re-read the queue, base and other panes
  after the asynchronous adoption or claim before applying anything.
  When the server acknowledges text recovery storage never took, the older
  stored generation is superseded and removed; if storage refuses that
  removal, it is recorded in `localStorage`
  (one `prks.editorRecovery.superseded.v2.<scope>.<draftId>` key per draft, so tabs
  never overwrite each other's marks), never adopted or restored by this
  or any other page (an already open tab reads the record again before it
  adopts), and removed once storage accepts it. If `localStorage` refuses
  that mark too, the page keeps its leave guard until the removal lands.
  Work Reminders (#474, slice 4) use the same runtime through the shared
  adapter `frontend/js/work-note-recovery.js` (kind `work-private-note`),
  with the same restore, Review, acknowledgement and superseded rules. The
  Reminders session in `ui.js` reports every edit before the 850 ms save
  debounce, and its lineage follows the session across a Work switch, a
  right-panel owner change, warm or cold park and re-tile. Reminders have
  no blocked state: text typed behind its own sent predecessor waits for it
  through the existing scope_busy retry. A queued Reminders row is not a
  saved note: the record and the leave guard stay until its acknowledgement.
  Folder Reminders (#534) use the same runtime through the same adapter
  (kind `folder-private-note`, entity type `folder`), with the same
  restore, Review, acknowledgement, tombstone and superseded rules. What the
  Folder kind supplies differs only in what it measures against: its base is
  the pane's observed `private_notes` Folder field (value, Folder field
  revision, source), its queued rows are `SET_FOLDER_FIELD` rows for that
  field, a base is verified by reading the Folder body and then its field
  revision from the server, and an acknowledgement is matched by op id and
  exact payload text while the base becomes what the server stores. A
  Folder field revision is never compared with a Work note revision. The
  Folder route restores once the base and the pending rows are read
  (`prksOpenFolderPrivateNotes`); the Folder Reminders card shows the shared
  notice and Review (`features/folder-detail/private-notes-recovery.ts`).
  Their save contract: `prksSaveFolderPrivateNoteDurably` (`folder-state.js`) saves
  only the `private_notes` field against that field's own revision (the
  Folder field revision, never a Work note revision) and answers with a
  code and the exact queued row (`queued` + `opId`, `unchanged`,
  `scope_busy` or `conflict` naming the row that holds the field,
  `unknown_base`, `unproven`, `too-long`, `failed`), never a throw.
  `prksFolderPrivateNoteAck` matches an acknowledgement to one row and its
  exact payload text, and reports what the server stores (stripped as
  Python's `str.strip()` strips, not `trim()`, as the
  acknowledgement reconciles into the cache).
  Folder Reminders sessions are per pane like Work ones
  (`ctx.ui.folderPrivateNoteSession`, the shared session lifecycle in
  `ui.js`), and each pane observes its acknowledged `private_notes` base
  (body from the Folder detail read before pending rows are overlaid,
  revision from the Folder sync-state, and where both came from). A base is
  `server` only when both halves are; an acknowledgement advances it, and
  an older read never moves it back. A session's own queued row is cleared
  only by that row's exact acknowledgement, never by another pane's.
- A device ID is an identity for synchronization, never authentication or trust.
  The server keys a device by the signed-in user and its ID, so the same ID
  under another account is another device.
- Editor state and observed projections belong to the Work's TabContext.
  The sync coordinator owns transport and retry policy, with one in-flight
  operation. Web Locks coordinate browser tabs, or claim leases where they are
  absent; IDB claims arbitrate edits.

Another tab's connection can only delay an open (`blocked`). The cache then reads
as empty and a local change is refused; both stores make no second request and
use the connection when the browser gives it. No page code deletes the queue: only
removing the account's data from the device does (`browser-scope.js`).

## Canonical server state

| Table | Purpose |
| --- | --- |
| `prks.sync_operations` | Durable idempotency ledger: normalized request hash, terminal result and original HTTP status |
| `prks.entity_revisions` | Revision counters, including absent-relationship tombstones |
| `prks.sync_tag_lifecycle` | Active Tags, merge redirects and explicit deletion history |

All are canonical backup state (`docs/postgresql-architecture.md` §6.6).
Relationship scope IDs are compact JSON arrays `[work_id, tag_id]`, not
delimiter-concatenated strings. Lifecycle history has no Tag foreign keys:
deleting a target must not erase historical redirects.

The ledger is **not automatically pruned**. Compaction is deferred until a
coordinated acknowledgement horizon can prove old operation IDs cannot retry.
Restoring a backup restores its ledger, revisions and lifecycle together.

## Protocol

`POST /api/sync/operations` accepts exactly one semantic operation:

```json
{
  "op_id": "c4b288d5-2077-44c6-917e-8956cce58cc5",
  "device_id": "c9f72f0c-d033-4757-aec5-eac1c5d025a2",
  "operation": "ADD_WORK_TAG",
  "entity_type": "work",
  "entity_id": "W-01234567",
  "payload": { "tag_id": "T-01234567" },
  "base_revision": 0,
  "occurred_at": "2026-09-11T12:00:00Z",
  "created_at": "2026-09-11T12:00:00Z",
  "depends_on": []
}
```

Registered operations are `ADD_WORK_TAG`, `REMOVE_WORK_TAG`, `MARK_WORK_OPENED`,
`SET_WORK_METADATA_FIELD`, `SET_WORK_SOURCE`, `ADD_WORK_PERSON_ROLE`,
`REMOVE_WORK_PERSON_ROLE`, `SET_WORK_PERSON_ROLE_CREDIT` and `CREATE_PERSON`. An
unregistered operation is `INVALID_ENVELOPE` and never reaches a handler.
`entity_type` is registered with the operation (`work` or `person`), not inferred
from the ID prefix -- Persons and Positions both use `P-`.
UUIDs, bounded IDs and timezone-aware timestamps are validated generically.
Unknown envelope fields are rejected.

`depends_on` is a list of other `op_id`s from the same device. Empty is the
common case. A non-empty list is executed only after every named operation is
already ledgered with `ACKNOWLEDGED`; otherwise the server answers
`UNSATISFIED_DEPENDENCY` and does **not** ledger the dependent.

The client treats that answer as **terminal**, not retryable. The coordinator
only sends an operation whose prerequisites it believes have succeeded, so a
server that disagrees is describing a state this device cannot argue its way out
of -- retrying it forever burns the queue behind it. The operation settles for
the user to resolve instead. Self-dependency, duplicates, and non-UUID entries
are `INVALID_ENVELOPE`. There is still no batch endpoint; one HTTP request is one
operation. Hashes cover the normalized immutable semantic envelope, with sorted
JSON keys and UTC timestamps.

The dispatcher refuses a body it cannot take before any envelope exists, with
400 and `code: "invalid_request"`. Its `error` says whether a retry can help:

- `invalid_json`: PRKS read the body and cannot store it (NUL or a lone surrogate).
  The answer is final. The coordinator settles the operation as
  `INVALID_ENVELOPE` and the queue goes on.
- Any other reason, such as `request_read_failed`: the operation stays pending
  under its original ID and is retried.

`base_revision` is structurally either a nonnegative safe integer or null, and
**which one is legal is the family's decision**. A Work-Tag edit requires a
counter: accepting null there would be accepting a client that cannot detect a
conflict, which silently overwrites another device. An open event requires
null: it has no prior state to be stale against. Payload validation is the
family's too -- `{"tag_id": ...}` for a relationship, `{}` for an open event.

One transaction performs ledger lookup, domain/lifecycle
validation, revision validation, relationship mutation, revision advancement
and ledger insertion. Any failure before commit rolls everything back.

Seen ID + matching hash replays the exact recorded result and HTTP status,
even after later lifecycle changes. A changed envelope with the same ID gives
`OP_ID_REUSE` and never executes. Validation errors precede the ledger;
transient execution errors are not ledgered.

For unseen operations, Work existence and Tag lifecycle are checked first:
active continues, merged returns `TAG_MERGED` with the ultimate active target,
deleted returns `TAG_DELETED`, and unknown/missing returns `ENTITY_NOT_FOUND`.
Merge redirects are compressed during merge, and the resolver also guards
against cycles. A chain whose ultimate target is deleted resolves as deleted.

| Base vs server revision | Desired vs current state | Result |
| --- | --- | --- |
| Current | Different | Apply, advance revision, ACK |
| Current | Same | ACK without advancement |
| Stale | Same | Convergent ACK without advancement |
| Stale | Different | `REVISION_CONFLICT`, HTTP 409 |
| Future | Either | `FUTURE_REVISION`, HTTP 400 |

A Work-Tag ACK includes `work_id`, `tag_id`, `present`, `server_revision`,
`changed`, and the Tag display snapshot needed to reconcile without a mandatory
extra GET. Conflicts include current revision, current state and requested
state. Terminal semantic outcomes retain their original HTTP classification.

## Work open events

`last_opened_at` is a **max-register over normalized `occurred_at`**, not
last-writer-wins: arrival order does not decide it. A device that reconnects on
Friday carrying Monday's open cannot drag the Work back to Monday, and must not
claim it was opened on Friday either -- so server receive time is not the
canonical event time. That is what makes the operation commutative, idempotent
and order-independent, and why there is no conflict outcome at all.

| Current | Event | Result |
| --- | --- | --- |
| NULL | any | apply, `changed` |
| older | newer | apply, `changed` |
| newer | older | no mutation, ACK `changed: false` |
| equal | equal | no mutation, ACK `changed: false` |

`changed: false` is an ordinary success, not an error: the canonical state
already reflects the event.

An OLD timestamp is legitimate -- a Work really can have been opened days ago
on a device that was offline -- and is never rejected; the max-register makes an
obsolete event a harmless no-op. A FUTURE timestamp is not legitimate, but the
activity behind it is: beyond `MAX_CLIENT_FUTURE_SKEW_SECONDS` (300) the
effective value is clamped to the server's receive time rather than discarded,
so a fast clock cannot pin a Work to the top of Recent.

Values are stored as `YYYY-MM-DD HH:MM:SS.mmm` in UTC
(`open_rules.format_moment`), which sorts lexicographically in
chronological order. Recent's `id ASC` tie-break is unchanged.

`POST /api/works/:id/opened` remains available for other canonical callers and
shares `open_rules.set_opened_at()` with the sync handler -- server-now is
simply that caller's event time. One column, one meaning. The browser has
exactly one open-event path, because two would let online and offline opens
diverge.

The ACK carries `code`, `work_id`, `changed`, `effective_opened_at` and the
compact `/api/recent` row (`recent_item` in `backend/sync/handlers/work_open.py`), so reconciliation needs no
second request and the client never rebuilds server-derived author or file
fields itself. `ENTITY_NOT_FOUND` is the only terminal outcome, and it is
consumed rather than parked: "apply my open event to a Work that no longer
exists" is not a choice anyone can make. Consumed events are counted in
Settings -> Diagnostics for the session, in memory and bounded.

## Recent: overlay and reconciliation

Pending open events are an overlay computed at render time
(`prksEffectiveRecent`), never written into `recent:index`: an unsynchronized
event must stay distinguishable from acknowledged server state, and Clear
offline cache must not erase it. The overlay reproduces the canonical order and
limit exactly, and is rebuilt from `prks-local-v2:<scope>`, so it survives a reload
rather than living in a tab's memory.

A Work the cached list does not already carry needs a display row; the event's
own bounded `local_context` snapshot supplies one, derived from the Work that
was actually rendered. It carries the Work's people, and every other overlay
applies after it, so the row shows its waiting edits. Links that do not fit
are left out. With neither, the event is skipped rather than rendered
as a fabricated card. Without a cached Recent snapshot at all, Recent stays
honestly unavailable offline -- one open event is not a Recent page -- and the
durable event still synchronizes later.

On acknowledgement the cached list is reconciled **in place** rather than
dropped, so an open no longer costs Recent its offline availability. The
`recent` domain generation is bumped before the read, so a `GET /api/recent`
that began earlier cannot publish its pre-acknowledgement body over it.
The ACK carries no revision, so it follows the shared ordering rule ("ACK
ordering: one shared core"): a list whose row already shows this open or a
later one is kept as it is; the row is written only into a list read before
the operation; any other list is dropped for the next read, because it may
hold a newer title or no row for a deleted Work.

Only never-sent open events coalesce, per Work, keeping the latest instant. A
SENT event is left alone: it may already be ledgered, and it does not need
cancelling, because the server takes the maximum and applying two open events
in either order gives the same canonical result. A clock that jumped backwards
cannot make an older event replace a newer pending one.

Recording an open is best-effort in a way a Work-Tag edit deliberately is not.
A durable-write failure for a Tag edit must be reported, because the user made
a change and would otherwise believe it was saved. An open event is activity
metadata the user never asked for: losing it costs a Recent ordering, and
refusing to show the Work over it would cost them what they actually wanted.
A render PRKS decided to do -- the reconnect refresh -- is not an open either.

## Work metadata fields

`backend/domain/works/metadata_rules.SYNCED_FIELDS` is the authoritative registry of
which Work fields synchronize; the client list is pinned against it by a test.
Today it holds `status`, `author_text`, `year`, `published_date`, `abstract`,
`publisher`, `location`, `edition`, `journal`, `volume`, `issue`, `pages` and
`doi`, plus `isbn`. Each owns a revision scope
`work-field / ["<work id>", "<field>"]` -- the same structural JSON encoding the
Work-Tag scopes use, so no delimiter has to be excluded from either component.
A missing row is revision 0. No schema change was needed: these live in the
existing `sync_entity_revisions` table.

The envelope payload is `{"field": ..., "value": ...}`, one operation type for
all of them rather than one per field: the semantic act is "set one supported
field to one scalar value", so 2E added `publisher` and `location` as registry
entries and nothing else, and 2G added `year` and `published_date` the same way
-- the cost of those two was never the operation, it was the fan-out below. The field must be in the server's own registry -- an
arbitrary column name from a client would be both an injection surface and a
way to reach fields these milestones deliberately exclude.

| Base vs field revision | Requested vs current value | Result |
| --- | --- | --- |
| Current | Different | Apply, advance that field's revision, ACK `changed: true` |
| Current | Same | ACK `changed: false`, no write |
| Stale | Same | Convergent ACK, no revision advance |
| Stale | Different | `REVISION_CONFLICT`, HTTP 409 |
| Future | Either | `FUTURE_REVISION`, HTTP 400 |

A stale base is only a conflict when the two devices actually disagree. Two
people typing the same DOI have converged, not collided.

**Values are stored exactly as a PATCH would store them.** Synchronization is
not a licence to start normalizing what PRKS never normalized: a DOI keeps its
case, an ISBN keeps its punctuation, a page range is not parsed, and whitespace
is not stripped. The only validation this layer adds is a per-field length
bound. NULL (a row older than the field) and `""` (one a user cleared)
are one logical value, so clearing an already-empty field is not a change.

The ACK carries `work_id`, `field`, `value`, `server_revision` and `changed`;
the conflict carries `current_revision`, `current_value` and `requested_value`.
Both are field-specific, so the UI can resolve one field without disturbing the
others. No second GET is needed before retiring the operation.

`GET /api/works/:id/metadata-state` returns the value and revision of every
supported field except the byte-limited ones, cached as entity kind
`work-metadata-state`. A byte-limited field's value is on the Work detail, so its
revision is there too: `GET /api/works/:id` carries `field_revisions`, read in the
same snapshot as the values. A value and a revision from two reads can pair an
old value with a newer revision, and a save measured against that pair replaces
another device's save (#1640). The editor pins each byte-limited pair once
per edit session; a panel remount or same-route refresh keeps it. A later Work read does not move it under a draft: only this
device's own acknowledgement, or a correction the form adopts, does. The metadata-state ETag hashes the
representation, so a value change, a same-length replacement and a
revision-only change all move it.

**The ordinary online PATCH advances the same revisions.** Revisions record
canonical history, not sync-endpoint history: if `PATCH /api/works/:id` could
change a DOI without moving `work-field / W:doi`, an offline device holding the
old value would have no way to discover it had been overtaken, and would
overwrite the newer value believing itself current. `update_work_metadata()`
compares canonical old and new values and advances only the fields that
actually changed, with values and revisions committing in one transaction -- a
stored value whose revision did not advance is exactly the state that makes
every other device's staleness check lie.

Work creation manufactures no revisions: initial values are revision 0.

## Hydration: four states, not a boolean

The synchronous overlay exists because Recently Added and Progress filter on
every keystroke. Its cost is that an empty pending map is ambiguous, so
hydration is four-valued -- `unread`, `loading`, `ready`, `unavailable` -- and
only `ready` licenses a caller to say "there is no pending value for this
field".

A failed IndexedDB read settles as **`unavailable`**, never `ready`. It proves
nothing about what is stored: operations persisted by an earlier session may
still be there. Waiters are released, because hanging the UI on a read that
already failed serves nobody, but the last known map is kept and an empty one
stays untrusted. The bibliographic fields then refuse to become editable -- a
save against an untrusted base could destroy a pending edit this session simply
could not see -- and the editor says so. Falling back to a direct PATCH is not
an option: online and offline keep the same durable-first contract. A later
successful refresh moves `unavailable` back to `ready` with no reload.

Entering Edit metadata before hydration settles waits for the read **already in
flight** -- one shared promise, never a second read, never a poll. Building the
draft from an un-hydrated map would show stale text after a reload and then ask
the user whether to discard changes they had already saved.

## Metadata: overlay, atomic save and per-field conflicts

### Cross-projection overlay (2E)

The effective Work is the acknowledged cached record plus durable
pending/conflicted field edits. Pending intent is never written into the cached
Work; the overlay is recomputed from `prks-local-v2:<scope>`, so it survives a reload,
and it is applied on every Work detail render rather than only while editing.
One renderer produces the bibliographic rows for both the first paint and the
overlay repaint, so they cannot drift.

**One transaction per group, however many fields it touched.** Save writes
each group that holds an edit, in form order. Every field of one group commits
together or none does. A later group that fails keeps its own error and its
unsaved draft, and an earlier group stays stored. Each group reports only its
own result, so the editor never says "Saved locally" for a group it did not
store.

Only fields the user actually changed become operations, and "changed" is
measured against what the form was **showing** -- the pending value if there is
one, otherwise the server's. Measuring against the server base instead is
subtly wrong in both directions: editing a field back to its server value would
look like no change and quietly strand the pending operation, and a field still
displaying an untouched pending value would look dirty on every save.

`work-metadata-state.js` overlays pending fields on each cached projection
that carries them. Both Recently Added and Folder detail filter these effective
rows, including files moved into a folder while offline.

The durable queue is read ONCE into a `workId -> {field: value}` map, not once
per row: Recently Added filters up to 50 rows synchronously on every keystroke,
and a query per row would be a storm. Effective rows are produced by copying
only the rows an edit touches -- the acknowledged array, in memory and in
IndexedDB, stays exactly what the server said. That matters more than it
sounds: this tab already shipped a bug where its RAM copy outlived an IndexedDB
invalidation, and writing pending values into it would be the same mistake with
a longer fuse. The memoized render is refused when either the coherence
generation or the overlay generation moves, and an overlay change repaints
without refetching, because nothing on the server moved.

Acknowledgement patches each cached row in place to preserve offline
availability. Each affected domain advances its generation before the read
so an earlier GET cannot overwrite the patch. Missing rows and missing
snapshots stay absent.

### Per-field save and conflicts

Coalescing is per field. Only never-sent rows may be rewritten, so a field whose
operation may already have reached the server, or whose operation is
conflicted, is temporarily busy -- and only that field. The other six stay
editable, which is the whole point of the scope.

A conflict belongs to the field. The editor shows this device's value and the
server's beside that input, with **Use server** and **Apply my value**. Use
server reconciles the reported state and discards the operation, creating
nothing. Apply my value creates a NEW operation against the reported current
revision; the conflicted id is never reused. Settings -> Diagnostics lists every
unsynchronized operation with its Work id, field, local value and the server's,
and can discard a conflicted one without the Work's page existing at all.

## Abstract: a large scalar with a derived projection

`abstract` is the first synchronized field that is neither small nor copied
verbatim into its projection, and it needed three decisions no earlier field
did.

**Size.** `MAX_ABSTRACT_UTF8_BYTES` is **1 MiB**, a deliberate PRKS product
rule rather than a measurement — an abstract is bibliographic summary text, and
long-form material belongs in Research Notes. It is enforced identically by the
ordinary PATCH, the sync handler, the durable local store and the editor before
enqueue, because an Abstract savable online and refused offline would be exactly
the split contract that moving a field to local-first exists to remove. It is
measured in **UTF-8 bytes**, never `len()`: a limit documented in bytes but
enforced in characters does not exist for the users most likely to reach it.
An over-limit value is refused visibly — the draft stays, nothing is enqueued,
nothing is sent. Nothing is ever truncated. The other small scalars keep their
code-point limits; switching those to bytes would quietly shorten each by a
factor of three for anyone writing CJK.

**The excerpt.** Progress renders `abstract_excerpt`, which the server derives
with `SUBSTR(COALESCE(abstract, ''), 1, 100)`, which counts **code points**;
JavaScript's `slice`/`substring` count UTF-16 code units, and the two disagree
for every astral character. `prksAbstractExcerpt()` is the canonical client
rule — first 100 Unicode code points, matching the server, *not* grapheme
clusters — and `tests/test_abstract_excerpt.py` pins equality across ASCII, accented Latin, CJK, emoji, mixed BMP/astral,
combining marks and the boundary at 100. It bounds the input slice before
expanding, so a megabyte Abstract costs nothing per render.

Progress never re-truncates the excerpt by UTF-16 units.

**Storage shape.** `abstract` is in `BYTE_LIMITED_FIELDS`, so the
`metadata-state` projection leaves it out. The Work detail holds the
acknowledged value and its revision (`field_revisions`); echoing up to a
megabyte into a second cached entity would double what the endpoint sends, what
IndexedDB stores and what every re-read costs. The editor takes that field's
base from the Work detail, and an acknowledgement patches the value and the
revision there in one write.

**Conflicts.** The durable operation row bounds a structured result to 2 KB, so
a byte-limited field reports `current_preview`, `current_bytes` and
`requested_bytes` instead of the two values — a conflict the browser cannot
store is a conflict the user never sees. Taking the server's version therefore
discards the local intent and invalidates the cached Work rather than trusting
a truncated copy. Diagnostics shows bounded previews and sizes, never a whole
value.

## Projection transforms

`FIELD_PROJECTIONS` says *which* cached projections a field reaches;
`PROJECTION_COLUMNS` in `work-metadata-state.js` says *how*:

| Field | Projection | Column | Transform |
| --- | --- | --- | --- |
| `publisher` | `works-browse`, `recently-added` | `publisher` | copied |
| `abstract` | `works-browse` | `abstract_excerpt` | **derived** (first 100 code points) |
| `year` | `works-browse`, `recent`, `recently-added` | `year` | copied |
| `published_date` | `works-browse`, `recent`, `recently-added` | `published_date` | copied |
| `status` | `works-browse`, `recent`, `recently-added` | `status` | copied |
| `author_text` | `works-browse`, `recent`, `recently-added` | `author_text` | copied |
| `thumb_page` | `works-browse`, `recent`, `recently-added` | `thumb_page` | **converted** (wire string → `integer \| null`) |

A declared projection the runtime cannot address is a wiring error, not
something to step over: `reconcileFieldProjections` returns false rather than
skipping it, and a test pins that every domain in `FIELD_PROJECTIONS` has a
list key. 2G shipped that guard because `recent` was declared and unmapped --
acknowledgements silently skipped `recent:index`, leaving the Recent catalog
serving a value the server no longer held.

Consumers ask for effective rows and never interpret durable operations
themselves, so a third field is a table entry rather than an `if` inside
whichever component happens to render it. The acknowledged patch applied at
reconciliation uses the *same* transform, so a row cannot visibly change when
the server answers.

## Fan-out: which fields reach which projections

Most synchronized fields are rendered on the Work detail and nowhere else. The
Work summary projection carries them, so cached Folder, Person and Playlist
details hold them in their payloads -- but no Work card, browse catalog, Concept,
Argument or Graph surface displays them, so a pending value needs no optimistic
propagation beyond the Work itself, and an acknowledgement invalidates no browse
catalog.

Local search uses `publisher` in `recently-added:index` and in
`works-browse:index`. The latter supplies cards for files moved into a
folder while its server snapshot still lacks those files. `abstract` is DERIVED
into `works-browse:index.abstract_excerpt`, which Progress renders, and 2F
exists because of that. `FIELD_PROJECTIONS` in
`backend/domain/works/metadata_rules.py` and `work-metadata-state.js` names both
dependencies on both sides, and the parity is pinned by a test -- an earlier
version of this table claimed publisher reached nothing else, which was wrong.

`year` and `published_date` are the HIGH FAN-OUT case, and 2G exists because of
them. Every Work card shows a year, so both reach all three browse catalogs,
and both are also embedded in cached Folder, Person and Playlist details, whose
rows are Work summaries. That is three cached lists plus an unbounded number of
cached entities per edit. Two mechanisms carry it:

| Reach | Mechanism | Where |
| --- | --- | --- |
| Three browse catalogs | `FIELD_PROJECTIONS` + `PROJECTION_COLUMNS` | `reconcileFieldProjections` |
| Embedded Work summaries in Folder / Person / Playlist details | `SUMMARY_FIELDS` + `store.getEntitiesByKind()` | `reconcileEmbeddedSummaries` |

Embedded rows are PATCHED rather than invalidated. Dropping three whole domains
for a one-field edit would cost the user every cached Folder, profile and
playlist -- and we know the exact new value, so there is nothing to re-fetch.
Each domain's generation advances BEFORE its rows are read, so a GET that began
earlier cannot publish its pre-acknowledgement body afterwards; the domain is
not blocked, because rows are being corrected, not invalidated. A field no
summary carries (`doi`, say) never touches those domains at all.

The displayed year is DERIVED, not stored: an explicit `year` wins, and
`published_date` supplies it otherwise. So a pending edit to either field can
move what a card shows, which is why both are registry entries rather than one.

The deferred fields do not share that property:

| Field | Also rendered or matched by |
| --- | --- |
| `source_url` | every Work card, via `prksInferWorkSourceKind()` deciding the thumbnail kind, and the Work detail's clickable "Original URL" row |
| `thumb_page` | every Work card, via the thumbnail URL |
| `author_text` | every Work card's credit line, in all three browse catalogs and in cached Folder / Person / Playlist details |
| `status` | Work card badges, the Progress route's grouping, and the same cached details |
| `doc_type` | Work card badges, the Types route's grouping, the Graph |
| `title` | all of the above, plus Concept details (mention titles), Argument details (source Works), Graph snapshots and the command palette |

## Status: a field that changes which GROUP a Work is in

Every field before `status` changed what a card SAID. Status changes where the
card IS. Progress renders one status at a time, selecting over the rows the
route hands it, so a pending Status has to make a Work **leave** the group the
server put it in and **join** the pending one -- before synchronization, and
across a reload.

That needs no new mechanism. The route already fetches `works-browse:index`,
overlays it with `prksEffectiveBrowseRows()` and hands the result to the Vue
Progress surface, which filters `w.status === status`. Adding
`status` to `FIELD_PROJECTIONS` and `PROJECTION_COLUMNS` is therefore the whole
change: the Progress view never learns what a durable operation is, and could not
disagree with any other surface about pending state if it wanted to.

### Where Status is read

| Surface | Reads | Overlay |
| --- | --- | --- |
| Work detail card and editor | the Work record | `prksEffectiveWorkSync()` |
| Progress groups | `works-browse:index` | `prksEffectiveBrowseRows()`, then the route's filter |
| Recently opened / Recently added cards | `recent:index`, `recently-added:index` | `prksEffectiveBrowseRows()` |
| Recently Added local search | `recently-added:index` | the same overlaid rows the cards use |
| Folder / Person / Playlist detail cards | embedded Work summaries | `prksEffectiveWorkSummaries()` |
| Search and Saved View result cards | a fresh server response | `prksEffectiveWorksSync()` in `prksEffectiveSearchResults()` |
| Types, Concepts, Arguments, Graph, command palette | do not render a Status badge | — |

### Where Status is written

| Path | Revision-aware | Note |
| --- | --- | --- |
| `SET_WORK_METADATA_FIELD` | yes | the only path the UI uses, online and offline |
| `PATCH /api/works/:id` | yes | routed through `set_field_on_conn` like every synchronized field |
| `bulk_update_works(action="set_status")` | **yes, since 2H** | see below |
| `add_work()` (create, Processing import) | n/a | a new Work starts at revision 0; construction is not a change |

**The bulk action applies the rule of `set_field_on_conn` to every Work at
once** (`metadata.set_synced_work_field`) inside its transaction, so only Works
whose Status actually changes advance, and values and revisions roll back
together. A bulk write that changed the value without
the revision would let a device holding the pre-bulk Status compare equal
revisions and overwrite the newer value.

### One validation rule

Status is the first synchronized field validated by an ALLOWLIST rather than a
length: a value outside `WORK_STATUSES` is not "too long", it is not a status.
`is_valid_field_value()` answers for every field and every path -- the sync
handler, the PATCH and the bulk action -- because a value savable by one path
and refused by another is the split contract that moving a field to
local-first exists to remove. The database CHECK constraint remains a last line
of defence: it raises an IntegrityError rather than telling the client what it
should have sent.

## `author_text`: a stored value that is not necessarily the displayed one

Every field before this one was shown, or not shown, as itself. `author_text`
is one of three possible sources of a Work's CREDIT, and it is the weakest but
one:

```
linked Author(s), else Interviewee(s)  ->  author_text  ->  linked Editor  ->  no credit
```

When `author_text` names more people than are linked, and every linked Author is
one of them, the credit shows all names in the order of `author_text`.
`prksWholeAuthorList()` in `frontend/js/research-links.js` and
`whole_author_list()` in `backend/domain/works/credits.py` hold that rule.

So a pending `author_text` always changes the FIELD and only sometimes changes
what the user sees. That is not a defect to design around; it is the existing
composition, and synchronization must not quietly take it over.

**The overlay produces the field; the existing credit helper decides the
rest.** `workCardCreditText()` in `frontend-app/src/components/work-card.ts`
is the single place that rule lives; `PrksWorkCard` renders its text. The ordering is the
whole design:

```
acknowledged row -> apply pending fields -> effective row -> credit helper -> card
```

Never the reverse. Composing the credit first and patching `author_text` onto
the rendered string afterwards cannot work: with a linked Author the patch must
do nothing, and with the field cleared it must reveal a *different* person
entirely. The command palette had precisely this ordering bug and 2I fixed it.

There are deliberately no `display_author`, `display_credit` or
`effective_credit` stored fields. A derived value that is also stored is two
sources of truth that drift the first time either input changes -- and a future
role-synchronization milestone must be able to change which value is *preferred*
without touching `author_text` at all.

### Local filters index the raw field, not the credit

Recently Added's filter searches `author_text` *and* `linked_authors`,
`primary_author` and `primary_editor` separately. A Work whose card credits a
linked Author can therefore still match on its hidden textual author. That is
existing behavior and 2I preserves it: the filter runs over effective rows, so
it matches the pending raw value -- this milestone is synchronization, not a
search redesign.

### Search membership is server-authoritative

The server decides which Works a search RETURNS and cannot know about a value
that has not been sent. Before synchronization:

- searching for a pending `author_text` does **not** discover the Work;
- searching for the acknowledged value still **does**;
- but any Work the server returns is rendered from `prksEffectiveWorksSync()`,
  so its visible credit reflects effective local state.

Changing that would require a local search index and result merging, which is
not this milestone. After acknowledgement the ordinary FTS machinery carries
the new value: `author_text` is an FTS column maintained by an `AFTER UPDATE ON
works` trigger, and the synchronized write is an ordinary UPDATE, so no manual
index maintenance exists or should be added.

### Where `author_text` is written

| Path | Revision-aware | Note |
| --- | --- | --- |
| `SET_WORK_METADATA_FIELD` | yes | the only path the editor uses, online and offline |
| `PATCH /api/works/:id` | yes | routed through `set_field_on_conn` like every synchronized field |
| `add_work()` — creation, Processing import, video oEmbed fill | n/a | all CREATE a Work; construction is not a change, so revision starts at 0 |

The Phase A audit found no other writer that mutates an existing Work's
`author_text`, and a test pins that result rather than leaving it as a claim.

### Validation

`author_text` is byte-limited at **64 KiB** — absurdly generous for an Author
or Channel name, which is the point. The number exists so that the field's size
is a PRKS *contract* rather than an accident of whichever storage layer happened
to refuse first: before 2I.1 the server accepted any length while the browser's
durable envelope stopped at 64 KiB of *serialized JSON*, so the same value was
savable online and impossible offline, and an Author name full of quotation
marks could fail for a reason no user could see.

The limit is enforced identically by the sync handler, the ordinary PATCH, the
editor before enqueue and the durable store, and it is measured in UTF-8 bytes —
a limit documented in bytes but enforced in characters does not exist for the
users most likely to reach it. Nothing is ever truncated: an over-limit value is
refused visibly, the draft stays, and nothing is stored or sent.

The editor trims leading and trailing whitespace before sending — exactly as it
did through the old PATCH, so that rule moved location without changing
meaning — and the server stores what it is given.

### Byte limits are a registry, not a branch

`BYTE_LIMITS` (server) and its mirrors in `work-metadata-state.js` and
`local-store.js` name every field whose bound is a storage concern. Membership
is the entire mechanism, and everything else is derived from it:

| Consequence | Why |
| --- | --- |
| The acknowledgement omits the value (`value_omitted: true`) | `sync_operations.result_json` has no retention policy; echoing the value back would make every edit a permanent second copy of it. The client reconstructs from its own immutable operation payload, so replay stays exact. |
| The Work detail carries the revision (`field_revisions`) | The Work detail already has the value, and a revision read apart from its value can pair an old value with a newer revision (#1640). |
| A conflict reports `current_preview` + byte counts | The browser bounds a durable structured result to 2 KB. Two large values would mean the client could not store the conflict at all — see below. |
| The durable store bounds the VALUE, not the JSON | Escaping doubles quotes and backslashes; measuring the encoded form would refuse a value exactly at the stated limit. The allowance is shape-scoped so it cannot smuggle an unbounded payload. |

A third large field is an entry in that registry. If it ever needs
field-specific code in any of the four rows above, the abstraction is the thing
to fix.

### A terminal result the client cannot store is worse than losing the edit

The browser persists a conflict in the durable operation row and refuses
anything over **2048 bytes of serialized JSON**. When that refusal fires the
settle fails, the coordinator reads it as a failed sync, and the operation
returns to pending — and retries forever, because the same oversized result
comes back every time. The user never reaches the conflict UI and has no way to
resolve anything. That is strictly worse than either value simply winning.

Bounding the preview by CHARACTERS did not prevent it, because a character
count, a byte count and a serialized size are three different measurements:

| Input | Code points | Column bytes | Serialized JSON bytes |
| --- | --- | --- | --- |
| `A` | 1 | 1 | 1 |
| `é` | 1 | 2 | 2 |
| `日` | 1 | 3 | 3 |
| `🧪` | 1 | 4 | 4 |
| `"` or `\` | 1 | 1 | 2 |
| `\u0001` (any C0 control without a short escape) | 1 | 1 | **6** |

So a 400-character preview of control characters serialized to ~2400 bytes, and
a 500-code-point `journal` conflict — which carries BOTH values in full —
reached over 6 KB. Both were storable by the server and unstorable by the
client.

`fit_terminal_result()` now guarantees the whole object fits, in two steps
ordered by how much the user loses:

1. A full-value result that does not fit **degrades to the bounded preview
   shape**. The client already renders that shape, and re-reads the
   authoritative value when the user takes the server's version.
2. The preview is then shortened to the longest prefix that still fits —
   by code points, so a surrogate pair is never split.

Two details make this a guarantee rather than an estimate. The server measures
with `ensure_ascii=False`, because `JSON.stringify` does not escape non-ASCII:
with Python's default the server would count `日` as six bytes where the browser
counts three, and truncate previews nobody needed truncated. And the server
measures the WHOLE answer including `work_id` and `field`, which the client's
handler projects away before storing — so the server's bound is deliberately
conservative, erring on the side the user can survive.

Because a small scalar's conflict may now arrive in either shape, the client
validates **what it received** rather than what the field's type implies. A
byte-limited field is still always bounded: accepting the full shape there
would admit a megabyte into the durable row.

## `thumb_page`: the wire value is not the column value

Every synchronized field before this one was a string in the editor, a string
on the wire and a string in the column, so those could be the same value
without anyone having to say so. `thumb_page` is where that stops being true,
and it needs four representations named explicitly:

| Boundary | Representation | Examples |
| --- | --- | --- |
| Editor control | string | `""`, `"3"` |
| Sync wire | canonical decimal string; `""` means "no explicit page" | `""`, `"3"` |
| Database column | `INTEGER NULL` | `NULL`, `3` |
| Work / browse row / embedded summary | `integer \| null` | `null`, `3` |

**The wire stays a string.** The operation envelope is validated, hashed,
compared and replayed as a string on both sides; widening `payload.value` to a
union type would mean touching every one of those for one field. So the
boundary converts, and `FIELD_CODECS` owns the conversion. A field with no
codec is the same string everywhere, which is why this looked like a copy for
four milestones — `copy()` in `PROJECTION_COLUMNS` was always a *conversion*
that happened to be the identity.

**A wire string in a cached row is not a cosmetic problem.** Every browse row
is validated with `prksIsOptionalNonNegativeInteger(row.thumb_page)`, so `"3"`
makes the row fail its own shape check and the whole cached catalog is
discarded as corrupt. The conversion therefore runs everywhere a value is
written into a Work-like object: the effective-Work overlay, the three
projection overlays, the embedded summaries, and acknowledgement
reconciliation. A selftest asserts the *real* validators still accept the rows
a pending value produces, and that the string it must never produce would
indeed be rejected — so the assertion cannot pass for a trivial reason.

**`metadata-state` keeps the wire form on purpose.** It is synchronization
bookkeeping: its `value` is what a base revision was observed against, in the
representation the protocol uses. The Work record is the entity. So the same
page is `"3"` in one projection and `3` in the other, and that difference is
the point rather than an inconsistency.

### Comparison happens on canonical meaning

Column `3`, wire `"3"` and wire `"003"` are one state; `NULL` and `""` are
another. Revisions record a change of STATE, so a difference in spelling
advances nothing — otherwise two devices that chose the same page would be told
they had collided, and every device holding the value would be handed
manufactured staleness.

### Refusing is not clearing

`0`, `-1`, `1.5`, `abc` and `+3` are refused, visibly, with the draft intact
and nothing enqueued. The ordinary PATCH refuses them too; it never clears the
field, which would tell the client the value had been emptied on purpose.

### Thumbnail resource identity

A thumbnail URL with no `?page=` means "whatever page the server currently has
stored". That is not an identity the client can reason about, and it is wrong
the moment an edit is pending: with page 5 stored and a clear pending, the
effective value is `null` — page 1 — but a page-less URL would still render
page 5 until the server heard about it.

So **the page is always stated**, including `?page=1` for `null`:

```
effective 3    ->  /api/works/W/thumbnail?page=3
effective null ->  /api/works/W/thumbnail?page=1
```

`?page=1` and a stored `NULL` select the same page and the same cached artifact
— `prks_thumb_cache_stem()` normalizes `None` and any value below 1 to 1 — so
this is the acknowledged behaviour written down rather than a change to it.
Stating it always means pending and acknowledged rendering run one code path.
The cost is one browser-cache miss per card the first time, because
`/thumbnail` and `/thumbnail?page=1` are different URLs to the browser while
being the same bytes to the server. The request coordinator classifies by
`URL.pathname`, so the query does not affect it.

Online, this also means a pending page renders immediately: the endpoint
already accepts an explicit page, so nothing waits for the column to change.
A thumbnail that fails to load is not a failed save — the durable operation and
the image request are separate, and a local edit is never rolled back because
an image fetch failed.

**Offline suppression still wins, absolutely.** `suppressThumbnail` is decided
*before* any URL is derived, so a cached card emits no thumbnail source at all
— a pending metadata edit is not a reason to start asking for bytes that cannot
arrive. Only the source is removed; the layout is untouched.

### Where `thumb_page` is written

| Path | Revision-aware | Note |
| --- | --- | --- |
| `SET_WORK_METADATA_FIELD` | yes | the only path the editor uses, online and offline |
| `PATCH /api/works/:id` | yes | validated, then canonicalized through the same codec |
| `add_work()` | n/a | creation starts at revision 0 |
| `update_processing_file()` | n/a | a *draft* on the `processing_files` staging table, which becomes a Work's value at import — never a mutation of an existing Work |

The audit found no other writer. `prune_orphan_pdf_thumbnails()` reads
`thumb_page`, but runs once at startup before the server accepts connections,
so it cannot race a pending client request.

## The metadata editor: four durable groups, no online-only save

The editor has no direct-PATCH mutation path left. Every user-editable Work
metadata value belongs to exactly one durable group:

| Group | Fields | Operation |
| --- | --- | --- |
| **Identity** | `title`, `doc_type` | `SET_WORK_METADATA_FIELD` |
| **Progress** | `status` | `SET_WORK_METADATA_FIELD` |
| **Bibliographic details** | `year`, `published_date`, `author_text`, `publisher`, `location`, `edition`, `journal`, `volume`, `issue`, `pages`, `isbn`, `doi`, `abstract`, `quote_permission`, `archive_name`, `archive_collection`, `archive_box`, `archive_folder`, `thumb_page`, `source_url` (non-video) | `SET_WORK_METADATA_FIELD` |
| **Video source** (video Works) | the whole identity | `SET_WORK_SOURCE` |

Each group is its own transaction and reports only its own conflicts, so a DOI
conflict never tells the user their Status needs a decision. The editor's one
**Save changes** writes each group with an unsaved edit in turn, one
transaction per group; it never puts two groups in one transaction. The video
source keeps its own Save.

`submitWorkMetaEdit()` is gone. Its last version sent an EMPTY payload, which
is what finishing the program looks like from the inside. A static test scans
every PATCH body in the frontend for a synchronized field name, because this
mistake has been made twice: the Playlist inline rename PATCHed `title`, and
the metadata editor PATCHed the whole bibliographic block.

## Work values held by reference in other entity families

`title` is the first field that lives inside caches which are not Work rows at
all. A Concept's backlinks, an Argument's sources and mentions, and a Research
Graph node each hold a Work value under their own key names, identified by a
foreign column:

| Cache | Collection | Key | Columns |
| --- | --- | --- | --- |
| `concept` | `mentions[]` | `work_id` | `title` |
| `argument` | `sources[]` | `work_id` | `title` -> **`work_title`** |
| `argument` | `mentions[]` | `work_id` | `title` |
| `research-graph-core` / `-people` | `nodes[]` (where `type === 'work'`) | `record_id` | `title` -> **`label`**, `doc_type` |

One registry (`WORK_REFERENCE_SHAPES`) describes all of them, so a component
never learns what a durable operation is and the next field is an entry rather
than another traversal. The same registry drives acknowledgement
reconciliation: a Title ACK patches every cached Concept, Argument and Graph
snapshot that names the Work, generation-fenced like every other domain, and
an unreadable cache blocks retirement rather than retiring on a guess.

**Patched, never invalidated.** A Title change reconciles values in cached
Concepts, Arguments, People and Playlists; it never stales them, because
destroying usable offline snapshots for a change whose exact shape is known is
the opposite of what the reconciler exists to do.

## Every canonical mutation advances revisions

Public add/remove, transactional bulk add/remove, Processing import, Tag merge
and Tag delete all share the connection-aware relationship boundary. Only
actual state changes advance a revision. No-op calls leave it unchanged.
Removing a relationship never deletes its revision tombstone.

Merge S → T advances every present W:S removed; W:T advances only if it was
previously absent. Work, Folder and Processing File Tag relationships migrate
in the same merge transaction as lifecycle history. Explicit Tag deletion
advances present relationships before deletion and records deleted lifecycle.

## Read models and coherence

`GET /api/tags` hashes the actual serialized representation. Same-length
renames, colors and aliases change the ETag; relationship changes do not.
`tags:index`, in the `tags` coherence domain, caches this read-only catalog.
Picker-sensitive fields (`id`, `name`, `color`, `aliases`) are validated before
publication and after cache reads. Malformed 200 responses preserve good cache;
malformed cached values are discarded best-effort and shown as unavailable.
There is no separate global RAM Tag catalog cache.

`GET /api/works/:id/tag-options` is cached as entity kind `work-tag-options`,
ID Work ID. It contains assigned active Tags and their relationship revisions,
plus `known_absent` active Tags with positive tombstone revisions. An active
catalog Tag omitted from both structures means never touched, revision zero.
Its ETag hashes its representation. It contains **no catalog ETag**; a rename
or recolor cannot stale every Work's relationship projection.

Catalog changes invalidate `tags:index`. Work, Folder and Processing File
relationship changes do not. Work relationship changes affect only that Work's
read models. Delete/merge responses also identify Works whose absent tombstones
were removed from the active-Tag projection. Server GETs expose direct-client
changes through representation ETags; there is no push or polling protocol.

## Local coalescing and overlay (Work Tags)

A relationship has at most one active local operation. Repeated pending intent
creates no duplicate. Returning to the observed base cancels the pending row
atomically, including after reload. The immutable envelope is never edited;
new intent after conflict resolution receives a new UUID.

**Only never-sent pending rows may coalesce.** A pending retry after a lost
response might already be ledgered. Its ID must survive and that Tag control
stays disabled until it settles. Other Tags stay usable. Conflicted rows also
require explicit resolution rather than coalescing.

A Work Tag control whose change is syncing stays enabled. A click on it waits,
within a bounded budget, for the send to settle and records the new intent
against the base that send produced; disabling it for the send's milliseconds
only swallowed clicks already in flight. The sync runtime stores a row as
acknowledged before it emits the ACK to the live editor, so a coalesce also
takes an acknowledged, not yet retired row in the same scope as its base when
that row is newer than the caller's. Another tab's sender emits its ACK as its
own only in that tab; this tab gets a `relayed` copy, which the Work Tag editor
does not use. So when a Work Tag change this panel showed as sent leaves the outbox
while the base has not moved past its envelope's base, the editor re-reads the
server's base and applies it to the Work, on its next paint and on a click
that would otherwise record nothing. Folder Tag controls have no such wait and
still disable while syncing.

**Relayed acknowledgements.** Web Locks let one tab send every tab's rows.
After the sender stores and reconciles an ACK, it posts it on the
BroadcastChannel `prks-sync-acknowledged`, naming its scope's database. A tab
of the same database whose bound Library epoch equals the operation's
`library_epoch` emits it as `{ relayed }`, never as `acknowledged`; listeners
that do not read `relayed` see a bare change. Only the Research Notes editor
moves its edit base for one. It accepts a relayed ACK for its Work when this tab's session
queued that row (the session records each row id it queued), or when the
editor shows the acknowledged body and holds nothing newer. It then moves the
observed base to the acknowledged revision and shows "All changes saved". Any
other tab keeps its base, so an edit typed over the older body is still
refused as stale. A Research Notes save also hears acknowledgements until it
settles: a queue read that raced the ACK does not leave it "Waiting to sync".

**An answer that comes after newer text.** Each retained Research Notes session
keeps the highest revision that an ACK, own or relayed, gave its text. The pane
that wrote the note can be on another page at that time. A committed session
gives its text up only for a note with a later revision. Without an ACK for its
text, or with typing, a save on its way or a queued row, the session keeps the
text. When an ACK is older than the revision the Work holds, an open pane that
still shows the acknowledged text, and has no newer edit, reads the note of the
server again. It does so for a relayed ACK too, for Research Notes and for
reminders, but not when the queue cannot be read.

A relayed note ACK of another window also starts a revision check of the open
Work (`frontend-app/src/features/work/notes-freshness.ts`). So do focus, a
returned connection, use after a pause and a slow timer. The check reads
`GET /api/works/:id/notes-state`. A note with no typing, no save on its way and
no queued row then takes the server body and revision together; any other note
keeps its base, so its save is refused as stale.

Effective Tags are acknowledged Work state plus durable pending/conflicted
operations. Unsynchronized state is never baked into cache records. A bounded
local display snapshot preserves the intent's label after catalog changes.

## Coordinator recovery and acknowledgement

Each wake that holds the coordinator lock recovers interrupted `syncing` rows
to pending, then retries the same ID. The lock is held for a whole send, so
such a row belongs to a tab that is gone. Startup also clears `acknowledged`
residue a crash left behind rather than resending it. Without Web Locks (LAN) every tab sends, so a
claim carries its runtime as owner and a two-minute lease. A sender waits for its
request, however slow, and sends nothing more meanwhile. Once the headers are
there the server has answered, so the body gets 20 seconds: after that the
download ends, the row returns to pending and the ledger answers the same
`op_id` again. Only a recognized answer resets the pause between failed sends.
A Web Lock leader holds the lock for that wait. A request still live when the
lease lapses is the one case where two requests for one operation can be in
flight; server idempotency applies it once. Another tab recovers a `syncing` row only after its lease
has lapsed, or when it has none; a sender that lost its claim leaves the row to
the tab that holds it, so its late ACK or failure changes nothing. Sending waits for an **observed** connectivity
result. The offline runtime starts in a provisional `online` state and
`navigator.onLine` reports link state, not PRKS reachability; claiming on
either would move a never-sent operation's attempt count off zero, and a
possibly-sent operation can no longer be coalesced or canceled locally. So the
queue stays shut until the first real reachability result arrives. Transient
failures use bounded exponential backoff with jitter; components own no retry
loops. While one row waits for its retry, a later independent edit of another
Work or Person (`independent` in the runtime's registry) may go first; every
other pair keeps the queue's order. A credit on a Work counts as an edit of its
Person too, because it also writes the Person's aliases. A wake during a drain runs the drain again.
An attempt stamped ahead of the clock (the clock was set back) is due at once.
Transport faults, malformed bodies and unexpected 2xx payloads all return the row
to retryable pending under its original ID; only recognized protocol errors are
terminal.

On ACK, the coordinator first reconciles existing Work and tag-options cache
snapshots, fencing older in-flight reads with coherence generations. Only after
cache writes succeed is the operation marked acknowledged. A failure retains
it as pending; replay repeats reconciliation safely. Missing cache bases stay
missing, and reconciliation needs no second mandatory server request. Once the
live UI has seen the ACK, the local operation is **retired**: `sync_operations`
on the server is the durable idempotency history, so the browser keeps no
growing record of completed work. Retirement is strictly last, so a crash
anywhere earlier leaves a replayable row rather than a lost edit.

### ACK ordering: one shared core

An ACK can arrive late (a slow response, a retry the ledger replays) after
this page already holds something newer: another device changed the same
target and this page read the result. The rule that keeps an older ACK from
overwriting it lives in one typed module, `frontend-app/src/sync/reconcile.ts`,
which classic code reaches as `prksSyncReconcile` (#1425):

- A held value that carries the target's own revision (a revision projection
  such as `work-tag-options`) is compared by revision. An older ACK is
  superseded and nothing is written; an equal or newer one applies.
- A held value without that revision (a Work or Folder detail, a browse row)
  is proven by **its place in the durable queue**. After a server response is
  validated, the offline read path takes a read-only watermark: the highest
  operation sequence ever claimed for sending, fenced by the queue database,
  the Library epoch and the device id (`readWatermark` in `local-store.js`).
  IndexedDB runs a read-only and a read-write transaction over the same store
  in creation order, so an operation with a higher sequence was sent after the
  response and every revision that could supersede its ACK was committed
  later. A read on reconnect, before the queue drains, therefore still proves
  the ACKs of the edits made offline. Until a device first records the mark,
  the last queued sequence stands in. Coalescing keeps a row and its
  sequence, or replaces it with a later one; retries keep it. A reset creates a new device id and a restore moves
  the epoch, so sequences from before either are never compared. No clock is
  compared. Cache envelopes record the watermark as `readOrder` (kept when an
  ACK patches the value); a value cached without one proves nothing. Live
  owners' values carry it in memory through patches.
- A value that already shows the ACK needs no proof.
- Tabs of one browser share the cache. The answer of a server GET is not
  written over a later read (`putList`, `putEntity` with `serverRead`). The
  store decides inside the write transaction. An answer with a lower server
  `revision` than the held value is older. Without revisions, an answer is
  older only when it arrived before the request of the held read was sent
  (`readOrder` of the answer before `readStart` of the held envelope). Two
  reads that overlap, and orders that do not compare, prove nothing: the
  write goes through. An answer that a caller got from a request another
  caller started (a joined GET, the burst cache) takes the read mark of
  that request (`startEvidence`). A caller that passes a mark never shares
  a request whose starter passed none, such as an existence probe: it
  sends its own GET.
- This rule applies only to server GET answers. An ACK write is never
  filtered: a skipped write would let its operation retire with the cache
  unchanged. The envelope it writes has no `readStart`: an ACK is not a
  read, so it proves nothing about a later answer.
- A write that is not a server GET answer (an ACK patch, a drop, a kind
  sweep, `clearAll`) fences what it writes with the shared cache clock. A GET
  takes the clock before its request (`readMark`). The store refuses the
  answer when a fence on its key, its kind or the whole cache is later than
  that clock. So a read that another tab began before an ACK patch never
  replaces the patch, whatever its read order (#1675). A GET without a known
  clock is written only where nothing fenced the key. A read begun after the
  fence is written as usual.
- An ACK reconciles every cache entry it touches as one unit (#1681). Its
  reads record what they saw; its writes commit in one transaction, and only
  if no entry it read changed meanwhile. When another tab wrote one, the
  handler runs again from fresh reads, so its patch lands on the newer read
  instead of replacing it. A failed attempt writes none of its patches, and
  the operation stays queued. The domain sweeps the attempt started still
  run, in their own unit: a sweep only deletes, so a retry, a reload or
  another tab reads less from the cache, never a value the ACK did not
  prove. A domain sweep of an ACK unit keeps a server read that began after
  a commit later than the first reconcile of that ACK in the page, and its
  fence does not refuse such a read still in flight: that read already
  includes the ACK. The page's domain generation gate admits it on the same
  evidence, after the sweep commits. A retry or a replay of the same operation keeps
  that cutoff, also after its unit committed, since the server returns the
  same ACK.
- A cached Work holds each note body with the revision it was read with
  (`research_note_revision`, `private_note_revision`; `GET /api/works/:id`
  reads both in the snapshot of the bodies). An edit MUST take its base body
  and base revision from the same Work read. A note ACK replaces the cached
  body and its revision together, and only when it is newer than the cached
  pair. A cached Work without the revision is dropped. An ACK older than the
  revision held by the mounted Work, its acknowledged copy or the edit base
  changes none of them.
- The cache name marks the envelope format (`prks-offline-v3`). A page
  that runs another bundle has a cache of its own, and no page reconciles
  the cache of another bundle. Reload every open page after an update.
- An ACK with no revision that places a row (a create, a Recent open) writes
  it only into a list read before the operation. A list that already holds
  the row keeps it as read; its read was later. A later list that lacks the
  row may have seen the record deleted, so it is dropped. Tags, Person
  catalogue rows, Folders, Positions, Concepts, Playlists, Person Groups and
  Recent follow this rule (`placeCreatedRow`, `reconcileRecentOpen`). A
  created Person's detail is written only where none is held.
- Anything else is **unproven**: the disposable cache drops the value so the
  next read refetches it, and a live owner applies the ACK (the user's own
  change must not vanish) and re-reads, adopting the server's answer only if
  nothing else replaced the value meanwhile. The deletion fences the key in
  the shared cache, so a value another tab caches from a later read is
  served again, also offline (#1676).

A sibling projection's revision can prove an ACK superseded for a detail, but
never proves the detail current: the detail may have been read later. The
pending overlay stays separate: caches hold acknowledged state only, and
`overlay` folds the durable queue over it at read time. No protocol or ledger
change is involved.

The same module pins **edit-session bases**. A field editor's Save is measured
against the revisions read when Edit opened (`pinEditBase`, `pinnedEdits`),
never against what PRKS holds when Save is pressed: re-reading at Save hands
the server the newest revision, and a stale draft then silently replaces a
change saved elsewhere. One read at Save is allowed: when the read at Edit
failed or does not prove what the form showed, the Argument editor
(`measuredUnits`) reads a value/revision pair at Save, and that pair is a base
only where it holds the value the form showed. A field whose open-time read already held a value the
form did not show has no known base; changing it is refused with a "changed
elsewhere" message and the draft is kept. This device's own unsent edit counts
as shown, at the revision it was measured against. An unsent edit the form
did not show belongs to another edit session on this device (another tab), and
the store refuses to replace it (`pending_elsewhere`) instead of dropping it.
Person Groups (#783), Playlists (#894) and Person profiles (#689) save this
way; Concept Definitions already did (#568).
Online-only editors follow the same rule on the server: a Saved View carries
a `revision`, and an update names the one its dialog opened on (`base_revision`)
or is refused with `409 revision_conflict` (#873). BibTeX export toggles send
only the fields a page changed, so a stale Settings tab cannot undo another
tab's toggles (#889).

### An acknowledgement states the stored row; the client never rebuilds it

A field acknowledgement can omit a byte-limited value because the client
already holds the authoritative copy in its own immutable operation. The source
aggregate is the case where that reasoning **stops being true**, and it stops in
two ways at once:

- **Derived columns.** The write also clears `thumb_url` and rewrites `urldate`.
  `urldate` is the server's own date; there is nothing for the client to
  reconstruct it from. A cached row that kept the old thumbnail shows video A's
  picture on a card that says video B.
- **Convergent writes.** Two devices choosing the same video in different
  spellings is not a change, so the server stores *nothing*. A client writing
  back "what I asked for" would then hold an acknowledged `source_url` the
  server does not have — and, worse, would keep the identity it last cached
  while the server has already moved to the converged one.

So `SET_WORK_SOURCE` acknowledges with the row as stored: all four identity
columns plus `thumb_url` and `urldate`, read back after the write. The client
copies them. This does put a second copy of the URL in the ledger, which holds
only a request hash otherwise — a real cost, accepted knowingly, because the
alternative is publishing acknowledged values the server never stored.

Reconciliation patches **only the columns a row already carries**: a browse row
has `thumb_url` but no `urldate`, and writing a column that projection never
receives makes the row fail its own shape validator, which discards the whole
catalog.

### The base a second edit is measured against has to move

An acknowledgement advances the source revision, and two places hold that
number: the cached `work-source-state` projection, and `state.observed` in an
editor that is still open. Leave either behind and the *second* change is
created against a revision the server has already passed — so the user
conflicts with their own previous edit, on a Work nobody else has touched. Both
are updated on ACK, and the cached one never moves backwards.

The base is a revision **with** the source it belongs to, and both come from
one answer: `GET /api/works/:id/source-state` returns the revision and the
stored source from one snapshot, and an ACK writes both into the cached
projection together. A revision paired with a separately read Work cannot be
proven safe: a read's time is when it finished, not when its snapshot was
taken, so an older identity beside a newer revision would let a Save overwrite
a source the user never saw. The editor shows the source its base belongs to.

### One unsynchronized intent per aggregate

Choosing video B and then video C before either is sent must leave **one**
operation naming C. A bare `enqueueOperation` per save left two immutable rows
sharing one base revision: the coordinator sends B, the revision advances, and
the user's own C then arrives stale — while the screen said C the whole time.
`saveWorkSource()` coalesces on the same rule the field and tag writers use:
only a NEVER SENT row may be rewritten, and editing back to the acknowledged
identity leaves no intent at all. A row that has been attempted might already be
ledgered, so it stays immutable and the save refuses with `scope_busy`.

`saveWorkNote()` replaces each lone surrogate with U+FFFD before it queues the
text, because the server refuses one. `saveFolderPrivateNoteDurably()` does the
same for Folder Reminders. A refused note is a conflict like any
other: a newer edit waits in its editor until the user discards the refused note
in Diagnostics, because another pane may hold the refused text.

`scope_busy` refuses the write; it does not record the newer intent anywhere.
The editor that asked keeps it. A whole-document note must not turn the refusal
into a dead error or let a later acknowledgement of the *older* row read as
"saved": Reminders and Research Notes (#465) keep the refused body dirty and
re-enqueue it once the attempted row settles. Acknowledgements are emitted
only in the runtime that sent the row, so when another browser tab settled it
the re-enqueued body is measured against a stale observed base and can park as
`REVISION_CONFLICT` rather than saving automatically. Cross-tab acknowledgement
and base coherence is #476 (roadmap overlap with #58/#310).

Identity, not URL text, decides all of this — `A -> B -> A` is no change even
when the two spellings of A differ.

### Resolving a conflict has to converge the resolver too

Retiring the conflicting operation is the smaller half of a resolution. The
device that raised it is still holding the state it raised it *from*, and the
source aggregate makes that visible in a way small scalar conflicts do not: its
terminal result carries a **bounded URL preview**, which `fit_terminal_result`
may shorten further to keep the whole object inside the client's durable limit.
There is deliberately not enough there to rebuild an authoritative source.

**Use server** therefore discards the local intent and then *re-reads*:
both the Work and `work-source-state` are invalidated — invalidating only the
Work left the cached source REVISION at its pre-conflict value, which is the
base the next save would be measured against — and the result replaces what the
tab is holding. Without that, the pending overlay disappeared and the user was
left looking at video A while the server held video C, with nothing remaining to
correct it.

Nothing asks for a "force" flag, because invalidation is what makes the read
authoritative: a read-through always tries the server first, and an invalidated
entity reports `unavailable` rather than falling back to a stale row. So if the
server is unreachable at that moment the discard still stands and the editor
stays **explicitly unavailable** — it must not fall back to the source the user
just decided against. It re-establishes the base by itself when connectivity
returns, because the editor is still on screen.

**Apply my source** creates a replacement against the revision the server
reported, and that replacement is still never-sent — so it is still coalescible.
The editor's base has to move with it, **both halves**:

- the *revision*, or changing one's mind again rewrites the replacement against
  a revision the server has already passed, and it conflicts a second time with
  the same edit;
- the *identity*, or returning to the server's own video reads as a change
  rather than as the cancellation it is — and gets sent, colliding with the very
  video it was converging on.

This is why the editor's observed base is `{revision, identity}` rather than a
bare revision, and why `SOURCE_REVISION_CONFLICT` reports `current_provider` and
`current_provider_id` beside the preview. Deriving identity by parsing the
preview would mean deriving it from a value designed to be shortened.


### Creation is the other place an identity comes into existence

Bounding the synchronization parser alone left the whole invariant bypassable,
because `add_work()` stored caller-supplied `provider`/`provider_id` verbatim
and only derived them when they were blank. A Work could therefore be created
carrying video B's URL and video A's id — so the viewer, which reads
`provider_id` first, played a video the row did not name — or with a
3000-character id that becomes unresolvable months later, when a conflict copies
it into `current_provider_id` and `fit_terminal_result` cannot shorten an
identity.

So `add_work()` enforces the same canonical parser, for every Work the product
will *treat* as a video rather than only those whose caller said so —
`effective_source_kind()` mirrors the runtime's own `prksInferWorkSourceKind()`,
and `source_kind = "video"` is persisted rather than left NULL, so a row the UI
calls a video is one the aggregate can act on. It is the right boundary rather
than the HTTP handler because it also covers scripts, fixtures, imports and any
future internal caller. A contradictory pair is **refused, not
repaired**: a caller passing video B's URL with video A's id has a bug, and
rewriting it silently would hide that bug while leaving the caller believing it
had asserted an identity. `provider`/`provider_id` are refused outright on a
Work that is not a video — they *are* video identity, and the kind inference can
still reach a video branch for a Work with no explicit kind and no file, where
`provider_id` would outrank the URL again.

Creation advances no revision: construction is not mutation, and a Work begins
at source revision 0 like every other scope.

The invariant this completes, from creation through every later mutation and
conflict:

> No video Work can enter canonical storage unless its URL, provider and
> provider_id describe one parser-validated, bounded source identity.

### Legacy rows are read, not migrated

Canonical creation can no longer produce a video Work without an explicit kind
and a derived identity, but older databases can. Those rows are classified by
the same `effective_source_kind()` the product reads them with, and their
identity is derived from the URL they already carry when none is stored — so
the source endpoint and the source mutation never disagree about whether a row
is a video. A row whose identity cannot be stated at all answers
`INVALID_SOURCE_STATE` on both, rather than one inventing an answer the other
refuses. See docs/work-source-identity.md for what is deliberately not guessed.

### The URL has a bound too, on both sides

`canonical_source()` bounds the URL at `MAX_SOURCE_URL_UTF8_BYTES`, and the
client did not — so it accepted a URL the server refuses. Not an
acknowledged-state corruption, since the durable store rejects it eventually,
but the user was told "could not save the video source locally" rather than that
the URL was too long. Parity that holds for identity and not for size is not
parity.

Both sides now follow one order: **trim, measure what would be stored, then
parse**. Measuring the raw input rejected a URL whose canonical form fits, purely
for surrounding whitespace the product removes. The measurement is in UTF-8
bytes on both sides — JavaScript's `.length` counts UTF-16 code units, so a limit
documented in bytes would silently not exist for the URLs most likely to reach
it.

### Identity is exact *because* it is bounded

The conflict makes two promises: identity is reported **exactly** — a truncated
video id names a different video, or none — and the whole terminal result
**always fits** the client's 2 KiB durable bound, so a conflict can always be
stored and therefore always be resolved.

Those are not independently grantable. While `provider_id` was "whatever
followed `v=`", a 3000-character id produced a ~3.2 KB conflict that stayed over
the limit *with the preview deleted entirely* — an acknowledgement that could
neither be stored nor shown, on a Work the user could then never fix. 400
percent-encoded control characters did the same at ~2.6 KB, because each one
serializes to six bytes as `\u0001`.

So identity has a canonical representation: `MAX_PROVIDER_ID_CHARS` (512) over
`[A-Za-z0-9_-]`, enforced in the one parser of video addresses on each side — the point
where an id comes into existence. A URL whose id is not a well-formed
identifier has no video id at all and is refused at the boundary, rather than
stored and discovered later by a conflict that cannot be delivered. The alphabet
also settles percent-encoding, which is where the two parsers could most easily
diverge (a query value is decoded on both sides, a path segment on neither):
`%` is not a legal identifier character, so every such spelling is refused by
both.

512 is generous on purpose — a YouTube id is 11 characters, a TED id is the name of the talk, and the
arithmetic ceiling where a worst-case conflict stops fitting is 1842. The margin
is checked by a test that builds the largest legal id on both sides together
with a preview long enough to be capped, and requires the fitted result to fit
anyway; raising the constant into the danger zone fails it.

### An ambiguous local history is refused, not guessed

One active `SET_WORK_SOURCE` per Work is the invariant, but a store written
before coalescing existed can already hold several. `getAll()` order is not a
decision, so acting on whichever row comes back first would resolve that history
differently on different devices. `saveWorkSource()` refuses with the count
instead, and repairs nothing: the rows are immutable user intent, and collapsing
them by guesswork here would destroy a choice nobody reviewed. Each conflict or
send ahead of them reduces the history to one on its own.

### Reappliability is a per-family registry

"Apply my value" re-sends the same intent against the revision the server
reported, so a terminal code qualifies only when it names one. The store
hard-coded the single string `REVISION_CONFLICT`, which meant the aggregate's
`SOURCE_REVISION_CONFLICT` reached the user with a button that threw when
pressed — a decision the UI offered and the store refused. `REAPPLIABLE_RESULTS`
lists the codes per family, and a static test pins it to what the editors
actually offer. `FUTURE_REVISION` is deliberately absent: a base *ahead* of the
server is not a stale edit the user can choose to win.

### The aggregate boundary binds the legacy PATCH too

`PATCH /api/works/:id` accepted `source_kind`, `provider`, `provider_id` and
`thumb_url` by name and validated none of them, so a client could write
`provider_id` alone and recreate exactly the contradiction this aggregate
prevents — with no revision advanced, so no other device could discover it.
Editing an existing Work now refuses those columns and says which operation to
use. Creation and import are unaffected: they write the whole identity at once
through `add_work`, where there is no prior value to contradict.

### An acknowledgement may only write the panel it owns

The right panel is shared by every workspace tab, so `#panel-content` and every
id inside it — `#meta-title` among them — belong to whichever tab currently owns
it, not to the tab whose operation is being acknowledged. The cached record and
the tab's own entity are addressed by id and are safe to patch from anywhere;
the DOM is not. An acknowledgement for an unfocused Work therefore writes its
entity and cache unconditionally, and touches an input **only** when its own ctx
still owns and focuses the panel, and then only by querying inside that panel.
A global `document.querySelector` there would let a background acknowledgement
publish one Work's value into the editor of another — which is the same
cross-Work publication the online PATCH path had to be guarded against, arriving
by a different route.

The same rule applies to reading: any Work value the detail panel renders
itself, rather than through the synchronized rows the editor repaints, must be
read from the EFFECTIVE Work (`prksEffectiveWorkSync`). `source_url` is the case
that made this concrete — the detail's "Original URL" row is a second rendering
of a synchronized field, and rendering it from the acknowledged record would
have shown a stale address in a link the user can click.

## Work-Person roles: an element, and what an element contains

The conflict unit is `work-person-role / [work_id, person_id, role_type]`, chosen
from the schema rather than from convenience. `roles`'s primary key includes
`order_index`, so ordering had to be ruled out deliberately: `add_role()` already
refused a second row for an existing triple, `order_index` is assigned by the
server as "append after what is there", **nothing in the product updates it** —
there is no reorder operation — and nothing requires the values to be
contiguous. Independent element operations therefore cannot produce an invalid
author order, and an aggregate would have made every unrelated link on one Work
a single conflict. The database now enforces that identity too: a unique index
on `(person_id, work_id, role_type)`, because the primary key alone would permit
two rows for one revision scope.

### The element's state is not a boolean

A link carries `credit_name` — the name as printed on *this* work — and that
value reaches `linked_authors`, the card credit, BibTeX and (when representable)
the Person's aliases. So an element's canonical state is **absent**, or
**present with a credit override**. Two devices that both link Jane as Author
with the same credit have converged; two that choose different names have not,
and a model comparing only presence would have called that agreement and
silently kept one.

Auto-promotion into `persons.aliases` is deliberate containment against the
legacy comma-delimited encoding: a credit such as `Smith, John` is preserved
exactly on the role and is **not** written into aliases (every reader would
split it into two false aliases). A simple credit that is already represented
is a no-op. When a promotable credit does append an alias, the write goes
through `person_metadata_rules.set_field_on_conn` so the Person
`[person_id, "aliases"]` revision advances with the value — never a direct
`UPDATE persons SET aliases=…` that would leave offline alias edits believing
themselves current. Role revision and Person-aliases revision remain separate
conflict scopes. The acknowledgement does not report the aliases revision:
promotion changed the aliases value too, and the client cannot build that value.
`reconcileWorkRole` and `reconcileCreatedWork` mark the cached Person changed
instead. Until it is read again, its aliases keep the revision they were read
at, so a stale aliases edit is refused as a conflict.

`ADD_WORK_PERSON_ROLE` therefore carries `credit_name` — linking with a custom
credit must not need two operations, which would briefly display the wrong name
— and `SET_WORK_PERSON_ROLE_CREDIT` edits it later under the same scope and
revision. An operation named ADD that silently edited an existing link would be
harder to reason about than a second named operation. An ADD that Undo makes
also carries the `order_index` that the link had, so an author comes back at the
same place in the citation; without it a link goes after all others. The
acknowledgement of a present link names its `order_index`.

### Construction is not mutation

A Work born with two Authors has not changed twice. `insert_initial_role()` is
the construction boundary: it validates, preserves the order the caller states —
at creation the caller *is* the authority on author order — and creates **no
revision**. `set_role_state()` is the mutation boundary: it validates, appends
server-side, and advances the revision on any semantic change. Work creation and
processing-file import use the first; `POST /api/roles`, the role DELETE, the
annotation `Mentioned` link and every durable operation use the second.

Routing construction through the mutation boundary made every created Work start
at revision 1 and discarded the importer's author order.

### One role vocabulary

Eight roles, validated at the canonical boundary rather than in the envelope
validator alone, so offline and online agree, and no accepted row can match no
filter, icon or BibTeX mapping. Refused, never
normalized: turning an unknown role into `Author` would assert a relationship
the user never described.

### What a browse row has to carry

The flattened credit columns (`linked_authors` joined, `primary_author`,
`primary_editor`) cannot support local relationship arithmetic: a pending
removal cannot be subtracted from `"Ann Lee, Bo Ng"` because names contain
commas, and a pending addition cannot tell whether an Author remains — which is
what decides Author vs `author_text`. So rows also carry `linked_people` with
`person_id`, `role_type`, `order_index`, `canonical_name`, `credit_name` and
`display_name`, in the same order the flattened columns use.

Both names, not just the resolved one: clearing an override has to reveal the
canonical name, and `"Mark Twain"` cannot be turned back into `"Samuel
Clemens"`. A row is self-sufficient for what it promises to render rather than
depending on a Person cache being present.

## User controls

Choose **Add tag** on a Work online once to prepare its catalog and
relationship snapshot. Offline Add needs a cached Work, catalog and tag-options.
Remove needs the Work and tag-options, so a missing catalog need not block it.
Creating a Tag is durable (`CREATE_TAG`): the picker's create row is live with
or without a server, and a following attachment waits on that construction via
`depends_on`.

The panel reports Offline · saved locally, Waiting to sync, Syncing, Conflict,
Sync failed, or All changes synced. Settings → Diagnostics shows durable
unsynchronized changes independently of disposable cache availability.

A revision conflict keeps local intent visible. **Use server state** reconciles
the reported server state and explicitly discards the conflict. **Apply my
change** creates a new operation against the reported current revision.
Merged Tags are not automatically redirected; the user can discard the local
change. Deleted/unknown Tags are never recreated. Diagnostics also permits
explicit conflict discard when the original Work is no longer available.
Structured terminal results are allowlisted and size-bounded, separate from
short retry error messages. None of this content belongs in logs.

## Entity identity (3B)

Distributed creation cannot copy `PRKSDatabase.generate_id()`'s historical
`{prefix}-` plus eight UUID hex characters. That was acceptable when one server
allocated IDs; eight hex digits are 32 bits, and several offline clients minting
the same prefix would eventually collide. New IDs are `{prefix}-` plus the full
32-character uppercase UUID hex (`uuid4().hex`). Existing eight-hex IDs stay
valid forever and are never rewritten.

The client generates the ID. The server stores that same string. There is no
temporary-ID → server-ID remapping. `CREATE_PERSON` requires the 32-hex form;
`ADD_WORK_PERSON_ROLE` still accepts any existing Person id.

Do not read type from the prefix. Positions also use `P-`. Graph nodes stay
namespaced (`person:` / `position:`). Argument markup still fits
`A-[A-Za-z0-9]{1,32}` because the 32 hex characters are the id body.

Tests and fixtures may still invent non-hex ids (`W-gone`, `PF-KEEPIMP`). Those
are not a production generator and are not a licence to keep minting 8-hex ids
from `generate_id()`.

## Dependencies (3B)

The first creation family is `CREATE_PERSON`. The first dependent operation is
`ADD_WORK_PERSON_ROLE` onto that new Person. The coordinator does not know
either name: it will not claim or send an operation whose `depends_on` entries
have not all **succeeded** in the local store, and it will not retire an
acknowledged row while a stored operation still names it. Missing a dependency
row means "not yet satisfied", never "already done" -- treating a retired
prerequisite as success is only safe because retirement itself waits for
dependents.

"Succeeded" is deliberately narrower than the `acknowledged` status. A
terminally REFUSED operation is also marked `acknowledged` on its way out --
that status means "the server has spoken and nothing further is owed", which is
true of a refusal too -- so it records the refusal alongside it, and readiness
requires the absence of that record. Without the distinction a creation the
server rejected unlocked the very relationship it could never support, and the
server then rejected that in turn.

Both the coordinator and `saveWorkPersonRole` apply that same rule, because both
decide whether a prerequisite is satisfied: one when choosing what to send, the
other when deciding whether a dependency is still needed at all.

A prerequisite that fails does not leave its dependents silently stuck. They are
settled as conflicts carrying `DEPENDENCY_FAILED`, so the user's intent survives
and is resolvable in Diagnostics rather than waiting forever on something that
can never arrive.

That settlement is **transitive**. Failure is propagated breadth-first from the
failed `op_id` over the whole stored graph with a visited set, so every
unresolved descendant is settled, and each one exactly once however many paths
reach it. Marking only the direct dependents was a half-propagation: in a chain
`A -> B -> C`, refusing `A` turned `B` into a conflict but left `C` pending
forever behind a prerequisite that had itself become a decision the user still
had to make -- durable state they could neither see the reason for nor clear.
Branches that end at an `acknowledged` row stop there: the server has already
spoken on it, so either its dependents are legitimately unblocked or its own
refusal did this same walk. Rows already in `conflict` are walked *through* but
not rewritten -- their recorded result is more specific than "something upstream
failed". The walk lives in the store, not the coordinator, because the store owns
the operation graph and can settle all of it in one transaction; a partial walk
is the same defect as no walk.

### Which operations may be prerequisites

**Any operation may be a prerequisite.** `depends_on` is deliberately *not*
restricted to construction families. Chains beyond one hop are already real --
crediting a role that was itself created offline against a Person created
offline is `CREATE_PERSON -> ADD_WORK_PERSON_ROLE ->
SET_WORK_PERSON_ROLE_CREDIT` -- and a restriction to `CREATE_*` would only push
that ordering into a family-specific mechanism that the coordinator could not
see.

The price of that generality is that **conflict resolution is part of the
dependency lifecycle**, because resolving is the one place an operation leaves
the graph while others may still be waiting behind it. Both answers account for
them:

* **Discard** -- the intent is gone for good, so the unresolved descendants
  become `DEPENDENCY_FAILED` conflicts of their own by the same walk. Dropping
  the row alone would leave them naming an operation the store no longer has:
  never eligible, never surfaced, never retired.
* **Reapply** -- the intent survives under a *new* `op_id`, so every operation
  that named the old one is repointed at the replacement and stays pending.
  Rewriting an envelope is sound only because a dependent of a conflicted
  operation cannot have been sent (eligibility requires every prerequisite to
  have *succeeded*); the store asserts that rather than assuming it, and refuses
  the resolution if a waiter has ever been attempted.

At enqueue, every named `op_id` must already exist in the store, must not repeat,
and must not be this operation. **Existence is necessary but not sufficient**: a
prerequisite that has already reached an unsuccessful terminal result cannot
acquire new dependents. Such a row is still in the store precisely because
something already depends on it -- retirement waits for dependents -- so it is
exactly the row a later operation can name by mistake, and naming it would mint
an operation that is born unsendable: readiness can never be satisfied, so it
sits as `pending` forever with nothing to explain it. The enqueue is refused
instead, with `dependency_failed` rather than `invalid_envelope`, because the
envelope is perfectly well formed and only a distinct code lets the caller say
what actually went wrong. Enqueue is also the last moment the user is still there
to be told.

"Already failed" is the exact negation of the success predicate above -- an
`acknowledged` row with a recorded result -- and not a second rule about
`server_result`, so the two cannot drift. A prerequisite that is pending,
syncing, or in an unresolved conflict is still a legal dependency: none of those
is a terminal outcome.

Family writers ask the store for that judgement rather than defining dependency
health themselves. `saveWorkPersonRole` distinguishes all three states of a
`CREATE_PERSON` for the same `person_id`: succeeded (the Person is canonical, so
no dependency is named and the row stays retirable), in flight (the link waits
for it), refused (the link is not a change that can be saved, and the save is
refused *there* with a message about the Person -- the enqueue boundary would
reject it too, but with an op_id and a protocol code that tell the user nothing
about what they were trying to do). Requiring the prerequisite to exist first is
also what makes cycles impossible without walking a graph: an operation can only
name one that is already stored, so a later operation can only ever depend on an
earlier one and no ordering lets two name each other. Both the generic
`enqueueOperation` and the family writers enforce this through one helper -- the
generic path once did not, which contradicted this paragraph and allowed a
permanently unsendable operation to be created. `saveWorkPersonRole` attaches a
pending `CREATE_PERSON` for that `person_id` automatically, so the role editor
cannot forget. If creation has already been acknowledged and retired, the Person
is canonical and `depends_on` is empty.

Server defense matches that: same-device, already-`ACKNOWLEDGED` ledger rows,
checked after idempotent replay and before `apply`. A dependent sent too early
is not burned into the ledger.

Deterministic order is the store's existing `sequence`, skipping unready rows
rather than stalling the queue on `pending[0]`. An independent edit may also pass
a row that waits for its retry (see “Coordinator recovery and acknowledgement”).
One in-flight operation remains.

## Offline Person editing (3C)

### Why the unit is a field

Every editable column on `persons` is an independent scalar: `first_name`,
`last_name`, `aliases`, `about`, `image_url`, the three encyclopedia links,
`links_other`, `birth_date`, `death_date`. A biography and a birth date are
separate decisions, so two devices that changed different ones have not
disagreed -- and a profile-level revision would tell them they had, forcing a
resolution UI over a conflict that does not exist. The canonical writer is
already field-shaped for the same reason: `update_person_profile` applies
whatever subset of `PERSON_METADATA_FIELDS` it is handed.

This is a reading of the schema, not a copy of the Work-metadata family. The
one form with one Save button in the UI is a grouping of controls; the store
therefore writes one operation per changed field, and a busy scope blocks only
its own field while the rest of the form stays editable.

Group membership is deliberately NOT in this vocabulary. It is a relationship,
not a scalar -- it is atomic with metadata on the ordinary PATCH precisely
because it is a different kind of thing -- so it remains a canonical request and
its controls stay disabled offline.

### Acknowledged, effective, draft

Three values, and an editor that collapses any two of them is wrong in a way
that only shows up later.

* The **acknowledged base** is what the server last confirmed, with the
  revision it carried. Both come from the cached `person` detail, which carries
  `field_revisions` beside the values (#1640). For a Person who exists only as a
  pending `CREATE_PERSON` it is the *construction payload* at revision 0.
* The **effective value** is that base overlaid with this device's
  unsynchronized intent. It is what every surface renders and what the editor
  is populated from.
* The **draft** is what is currently typed.

The editor opens on the effective value. When its edit session starts, it pins
each field's base (`prksPinPersonProfileEditBase`): the acknowledged value and
revision where they hold what the form shows, or this device's own unsent edit
at the revision it was measured against. A Save sends only the fields the user
changed, each measured against that pinned base (`pinnedEdits`), never against a
base read at Save. Getting this wrong is a real defect:

* Base read at Save: another tab's or device's save is already acknowledged, so
  an older draft is measured against its revision and silently replaces it
  (#689).
* Base taken from the effective record: editing a field back to the value the
  server actually holds looks like a change, so the pending operation is
  replaced instead of cancelled and the queue keeps asking for a value nobody
  changed. `A -> B -> A` must leave *zero* operations.
* Saving the whole form every time: one syncing or conflicted field refuses the
  entire save, so a single undecided biography makes the birth date
  uneditable. That destroys exactly the independence the per-field conflict
  unit exists to provide.

`prksAcknowledgedPersonBase` and `prksPinPersonProfileEditBase` own these rules,
so a component never reads the durable queue itself and cannot grow a second
interpretation of what a pending operation means.

### Parity with the ordinary PATCH

`SET_PERSON_METADATA_FIELD` accepts exactly the field vocabulary `CREATE_PERSON`
does, and exactly the same values: any string, except an `image_url` the
portrait normalizer refuses. There are **no per-field byte bounds**, because the
creation family has none either and the generic envelope bound already caps what
a durable operation may carry; inventing one here would make a value savable
through one path and refused through another.

`update_person_metadata` and `update_person_profile` now write through
`person_metadata_rules.set_field_on_conn` -- the same boundary the handler uses.
Revisions record CANONICAL history, not sync-endpoint history: an online PATCH
that bypassed them would leave an offline device holding the old value with no
way to discover it was overtaken, and it would overwrite the newer value
believing itself current. A no-op write advances nothing, and NULL and `""` are
the same state.

`GET /api/persons/{id}` carries `field_revisions`, read in the same snapshot as
the values. There is no separate revisions read: a revision read apart from its
value can pair an old value with a newer revision, and a save measured against
that pair replaces another device's save (#1640). The acknowledgement omits the
value: the ledger has no retention policy, and a result the client cannot
durably store is read as a failed sync and retried forever. The client holds the
authoritative value in its own immutable payload. `CREATE_PERSON` acknowledges
with the Person's `field_revisions`, so the cached detail it writes is a full
base.

### Composition with a Person created offline

An edit to a Person who exists only because of a pending `CREATE_PERSON` is a
**separate operation carrying `depends_on: [creation]`** -- never folded into
the creation's payload. Two reasons, both structural: the creation may already
be in flight, and rewriting an envelope that might have been sent is the one way
to apply it twice; and two decisions the user made separately stay two
operations, so a refused creation fails the edit *visibly*, through the same
transitive propagation as everything else, instead of silently taking an
unrelated change with it. Ordering comes from the generic dependency mechanism,
with nothing private to this family.

That Person's base revisions are all 0 -- known, not assumed, because the server
has never heard of them. For every other Person, a cached detail without
`field_revisions` means the revisions are UNKNOWN, and the save is refused rather than
guessing 0: guessing would silently overwrite whatever another device wrote,
which is the one thing a base revision exists to prevent.

### What a pending edit reaches, and what an acknowledgement does

A pending edit is an overlay over the durable queue and is never written into
the acknowledged cache. It reaches the Person detail, the People index and
every catalogue row through `prksEffectivePersonFields` /
`prksEffectivePersonRows`, and the NAME fields additionally reach rows that only
*display* a Person -- a Work's `roles[]`, a Graph label, a cached Argument
source -- through `prksApplyPendingPersonNames`, hydrated alongside the other
overlays so a card knows the pending name before it paints.

On acknowledgement the reconciler PATCHES what holds the value (the `person`
snapshot, value and revision together, and the People index) and
INVALIDATES the read models that merely display the name, and only when a
displayed field changed. Those rows are keyed by Work rather than by Person, so
there is no precise patch to make -- and reconciliation only ever runs while
connected, which is exactly when a refetch is affordable. The ordinary PATCH
boundary drew the same line before this milestone, for the same reason: a
biography, a link or a date is absent from all of them and must not cost the
user their cache.

## Person Groups (3D)

Four shapes over one entity, and the split is a reading of the schema rather
than a template.

| Operation | Shape | Conflict unit | Base revision |
| --- | --- | --- | --- |
| `CREATE_PERSON_GROUP` | construction | the group | none |
| `SET_PERSON_GROUP_FIELD` | scalar mutation | one field | `person-group-field/[group, field]` |
| `ADD_PERSON_GROUP_MEMBER` / `REMOVE_PERSON_GROUP_MEMBER` | relationship | one `(group, person)` pair | `person-group-member/[group, person]` |
| `DELETE_PERSON_GROUP` | destruction | the identity | none |

### Why membership is a pair and not a replacement

The ordinary PATCH replaces a Person's whole group set, and the Person editor
still presents it that way. The durable family does not: a set replacement
would make every membership on one Person a single conflict unit, so two
devices that added *different* people to one group -- or the same person to two
different groups -- would be told they had disagreed. The editor diffs its draft
and writes one intent per changed pair, exactly as the Work-Person role family
does for the same reason.

### Why deletion carries no base revision

Destruction addresses an identity, not a value. Absence is idempotent, so there
is no second state for two devices to disagree about, and a revision would
manufacture a conflict with no answer. A rename that arrives after the deletion
is told `ENTITY_NOT_FOUND` and becomes the user's decision -- the honest answer
rather than an invented disagreement.

Deleting cancels every unsynchronized operation naming the group that has NEVER
been attempted: sending "rename it" immediately before "delete it" asks the
server to do work the next operation destroys. A row that may already be on the
wire is left alone -- rewriting a sent envelope is the one way to apply it twice
-- and the deletion is ordered behind it so the server sees the user's decisions
in the order they made them. A group created on this device and never sent folds
away entirely: the creation is cancelled too, and nothing about the group ever
reaches the server.

A group carrying a pending deletion accepts nothing else. The only possible
outcome for a later edit would be `ENTITY_NOT_FOUND` -- born unsendable -- so it
is refused at enqueue time, in the terms the user was working in.

Deleting an offline-created Group that was never sent preserves independently
authored child Group creations: their durable IDs and edits survive, and their
pending construction is rebased to the deleted Group's intended ancestor (or
root). If a pending move or potentially-sent operation makes that rewrite
unsafe, the deletion refuses without changing any queue rows.

For a server-existing or possibly-sent Group, outstanding child creations and
moves *into* that Group must settle before its deletion is dispatched. These are
**ordering-only** barriers, checked by the Person Group delete handler via
`readyToSend`, not `depends_on` prerequisites. A pending child move can be
coalesced/replaced and a child creation can fail with a visible conflict:
neither should strand the independent parent deletion. The handler considers
only pending/syncing children and moves; terminal conflicts do not block it.

### Canonical rules stay canonical

Name uniqueness (case-insensitive) and the acyclicity of the hierarchy are
enforced on the server, because only the server sees every group. The client
resolves a typed parent name against its own effective catalogue and refuses an
obviously local problem early -- a better error, sooner -- but its answer can
never be the authoritative one. Both come back as named terminal codes
(`NAME_TAKEN`, `PARENT_NOT_FOUND`, `PARENT_CYCLE`), and Diagnostics turns each
into a sentence: a group refused because its name is taken and one refused
because its parent would make a cycle are different problems with different
fixes.

Two groups this device created compose through the generic dependency
mechanism: a group created inside another waits for it, a reparent into a
locally-created group waits for it, and a membership between a Person and a
Group both created here waits for both. Nothing about that ordering is private
to this family.

### Deletion is a tombstone, never a destruction

A pending deletion hides the group from the effective catalogue and reparents
its children to its own parent, exactly as the canonical delete does -- so the
effective hierarchy stays connected instead of growing an orphan the moment a
delete is enqueued. The acknowledged rows are untouched, so a refusal restores
the group by doing nothing at all.

### An edit refused by a rule shows nowhere

A rename the server refuses because the name is taken (`NAME_TAKEN` for a Group
name; `CONCEPT_EXISTS`, `AMBIGUOUS_CONCEPT` or `ALIAS_CONFLICT` for a Concept
identity) stays a conflict row, but it is no overlay: every surface shows the
name the server kept (`prksRefusedEdit` in `local-store.js`). The same is true
of Concept parents that are gone or would make a cycle (`PARENT_NOT_FOUND`,
`CONCEPT_CYCLE`). The page shows a "Not saved" notice with the reason, and an
open detail page repaints when the refusal arrives. The next edit replaces the refused row in its own
transaction, unless a queued row still waits on it. Any other conflict, such as
`REVISION_CONFLICT`, still blocks the next edit until the user decides.

### What the ordinary endpoints share

`add_person_group`, `update_person_group`, `delete_person_group`,
`add_person_to_group`, `remove_person_from_group`, `set_person_group_memberships`
and the group half of `update_person_profile` all write through
`group_rules`. Revisions record CANONICAL history, not sync-endpoint
history. Two consequences worth stating:

* replacing a membership set DIFFS it rather than deleting and reinserting, so
  a profile save that did not touch the groups advances nothing;
* deleting a group reparents its children *and advances their `parent_id`
  revisions*, because that is a canonical change to other groups -- without it a
  device holding a child's old parent would have no way to discover it had been
  overtaken.

`GET /api/person-groups/{id}/sync-state` reports field revisions and membership
revisions (tombstones included); `GET /api/persons/{id}/group-state` reports the
same membership scopes from the Person's end, because membership is edited from
both. Both are revisions only: the catalogue already carries every group's name,
parent and description, and the detail carries its members.

### Person deletion

`DELETE_PERSON` carries no base revision, for the same reason
`DELETE_PERSON_GROUP` does not: destruction addresses an identity rather than a
value.

The protection is the ordinary endpoint's, unchanged and still canonical: a
Person credited on a file is refused with `PERSON_HAS_LINKS`, never cascaded.
The client keeps the same check locally as an earlier, better error, but the
server's is the one that decides.

Deleting cancels every unsynchronized operation naming that Person -- their own
field edits, their group memberships, and the links that credit them on a file
-- that has never been attempted. Cancelling the links matters twice over:
sending "credit them on this file" immediately before "delete them" asks the
server to do work the next operation destroys, and it would make the deletion
fail, because a credited Person is protected. A row that may already be on the
wire stays immutable and the deletion queues behind it, so a link that did land
produces an honest refusal rather than a silent cascade.

Memberships are removed through the Group family's revision-aware boundary, so a
device holding "this person is in that group" can discover it was overtaken
rather than replaying an add against somebody who no longer exists.

## The Tag vocabulary (3E)

The Work-Tag *relationship* has been durable since Phase 2. `CREATE_TAG`,
`SET_TAG_FIELD`, `DELETE_TAG` and `MERGE_TAG` are the other half.

`SET_TAG_FIELD` sets the `name` or the `color` of one Tag. Each of the two has
its own revision (`field_revisions`), so a rename on one device and a new color
on another both apply. A second edit of one field replaces the first while that
one was never sent, and waits for its answer when it was. The base moves on only
with an edit that the row showed (`pendingOp`) or that the page made itself; an
edit of another tab that the user did not see is refused with
`REVISION_CONFLICT`. An answer changes the chips of an open Work or Folder under
the shared ordering rule: the chips carry no revision, so a copy that is not
proven older is read again. A name that another
Tag has, also as an alias, is refused with `NAME_TAKEN` and the id of that Tag;
the Tags page then offers the merge. The former name becomes an alias when a
Work, a Folder or a Saved View uses the Tag, so that a link by name keeps
finding it. The answer names the Works and Folders whose cached copies show the
old value. The effective catalogue and the chips of a Work or Folder overlay a
pending name and color, and nothing pending is written to the cache.

A Tag name is unique across canonical names **and aliases**, case-insensitively,
and only the server sees every Tag. A client that minted an id for a name
somebody else already used is refused with `NAME_TAKEN`, which carries the id it
collided with. It is deliberately NOT converged onto that Tag: operations
already queued behind the creation name the id this device minted, and silently
redirecting them to a different Tag is exactly what the Work-Tag family refuses
to do when a Tag turns out to have been merged. The ordinary `POST /api/tags`
keeps converging, because nothing is queued behind it.

Construction goes through `insert_tag_on_conn` on both paths, so a Tag can never
exist without the `sync_tag_lifecycle` row every later answer about it is read
from -- a Tag inserted without one comes back `UNKNOWN` to the very relationship
family that depends on it.

Deletion carries no base revision and cancels every unsynchronized operation
naming the Tag that was never attempted: attaching a Tag immediately before
deleting it asks the server to do work the next operation destroys. A row that
may be on the wire is waited for instead. The lifecycle row survives the Tag, so
an offline device replaying an attach is told the Tag was `DELETED` rather than
that it never existed.

### Merge is an identity transform

`MERGE_TAG` rewrites source → target: relationships move, the source name
becomes an alias of the target when the names differ, and the source lifecycle
row survives as `merged`. It carries no base revision — the conflict unit is the
identity, not a value. The client refuses the merge while any unsynchronized
operation still names the source, rather than retargeting intents whose base
revision belongs to a scope about to change; a pending merge hides the source
from the catalogue and from chips, and relationship coalescing rejects that
doomed id. Acknowledgement patches `tags:index` and stales exactly the Works and
Folders the answer names (including Folder-tag option projections), the same
way delete does.

Tag identity stays PERSISTENT. Nothing here garbage-collects an unused Tag.

## Work creation (CREATE_WORK)

Video construction under a client-minted `W-` id. Empty
`base_revision`. Payload carries title/status/doc_type/bibliographic scalars,
source intent `{kind: "video", url}`, optional `folder_id` / `playlist_id`, and
initial `roles[]`. Provider columns are derived inside the mutation boundary via
the same `canonical_new_source` / `canonical_source` path as ordinary
`POST /api/works` and `SET_WORK_SOURCE`. PDF / binary construction is refused —
that stays intentionally online-only until durable Blob storage exists.

The scalars follow the one new-Work rule (`backend/domain/works/new_work.py`)
that `POST /api/works`, BibTeX/RIS import and the Processing import also use:
text is stored stripped, a blank title is "Untitled", and a value the metadata
or note edit refuses (size, status, NUL) is `INVALID_ENVELOPE`.

Filing into Uncategorized (when `folder_id` is blank) and attaching playlist /
roles are construction, not mutation: no folder/playlist/role revisions advance.
Missing folder / playlist / person targets are named refusals
(`FOLDER_NOT_FOUND` / `PLAYLIST_NOT_FOUND` / `PERSON_NOT_FOUND`); the client
orders behind pending `CREATE_FOLDER` / `CREATE_PLAYLIST` / `CREATE_PERSON` via
`depends_on`. A second envelope for an id that already exists acknowledges
without overwriting, and reports the Work's present Folder, Playlist and role
count. It checks no target, because one it names can be deleted since.

Selected Tags at create time are ordinary `ADD_WORK_TAG` operations written in
the **same** local-store transaction as `CREATE_WORK`. Each tag row depends on
the new create (and on any pending `CREATE_TAG`). Sync wakes only after that
batch commits — never between create and tags. Tags are not stuffed into the
`CREATE_WORK` payload.

Acknowledgement fences folders, works-browse and recently-added always; playlists
when construction carried a playlist; people and person-groups when it carried
roles. Recent is deliberately untouched. Pending creates overlay Work detail
from the durable envelope; never written into `prks-offline-v3:<scope>`.

## Work deletion (DELETE_WORK)

Destruction of a Work identity. Empty payload, null base revision. Absence is
convergence (`ACKNOWLEDGED` with `changed: false`) — the ordinary
`DELETE /api/works/:id` has never refused a delete, and offline invents no
`WORK_IN_USE` refusal. Cascade covers relationships only (tags/roles/folder/
playlist/annotations/argument_sources relationships only; Tags/Persons/Arguments
themselves stay). Filesystem and derived-index cleanup remain post-commit
best-effort via `work_deletion.cleanup_after_work_delete`, shared with the HTTP
path.

Managed-PDF removal is **replay-safe**: cleanup always re-checks whether any
*current* Work row still resolves to that managed filename. A deletion-time
`managed_pdf_still_referenced` snapshot is never authoritative — an exact
`op_id` replay can arrive after another Work has begun sharing the file.

The immortal `sync_operations` ledger stores only the wire ACK shape
(`code` / `work_id` / `changed`). The managed `file_path` may appear on the
first in-memory apply return so post-commit cleanup can run once; it is
redacted before ledger insert and stripped from the HTTP body. Filenames and
paths must not live indefinitely in sync history (logging/privacy rules).
Replay without a path skips PDF removal (index/thumbnail cleanup still runs);
that prefers a possible orphan over deleting live shared bytes.

The client cancels never-sent *Work-owned* operations. Independently authored
Argument/Stance constructions and source replacements are not disposable merely
because they cite the Work: a never-attempted envelope retains its original op
id, name/body, other citations, targets and dependent edits, while only that
Work citation is removed. A never-sent `CREATE_WORK` still folds away entirely,
with the Project links to it, without discarding those independent Argument
operations.

For a server-existing Work, a possibly-sent Argument construction and a source
replacement affecting its source revision must settle before the Work delete.
That is a **family-owned ordering barrier**, checked on the live durable queue
by the Work delete handler's `readyToSend(op, byId)` callback, not a mandatory
successful `depends_on` prerequisite. A never-attempted source replacement
that has already removed the deleted Work from its payload carries the
`local_context.pending_work_deletions` marker until it settles; its original
op id is retained across coalescing while the Argument remains. If the user
also deletes the Argument, an unsent source replacement is superseded and
cancelled, releasing the Work's ordering barrier. Potentially sent edits to
that Argument (field, source, and target changes) remain immutable: the
Argument delete handler waits for their **terminal outcomes** using its own
`readyToSend` predicate, not success-only `depends_on` links. This includes
revision conflicts: deleting an Argument does not require an earlier edit to
succeed, and the refused edit remains visible in Diagnostics. The marker is
local only, never part of the sync wire protocol. Terminally refused
Argument/source edits do not block independent Work or Argument deletion; an
unrelated Argument change does not delay Work deletion.

Acknowledgement fences Concepts, Arguments, People, Person Groups, Folders,
Playlists, browse catalogs and Research Graph core the same way the previous
online-only `deleteWork` published coherence.

## Folders (3F)

Four shapes, and the split is a reading of the schema rather than a template.

| Operation | Shape | Conflict unit | Base revision |
| --- | --- | --- | --- |
| `CREATE_FOLDER` | construction | the folder | none |
| `SET_FOLDER_FIELD` | scalar mutation | one field | `folder-field/[folder, field]` |
| `SET_WORK_FOLDER` | scalar mutation of the WORK | the Work | `work-folder/[work]` |
| `ADD_FOLDER_TAG` / `REMOVE_FOLDER_TAG` | relationship element | `(folder, tag)` | `folder-tag/[folder, tag]` |
| `DELETE_FOLDER` | destruction | the identity | none |

### Folder tags mirror Work tags

`ADD_FOLDER_TAG` / `REMOVE_FOLDER_TAG` are the same shape as Work-Tag
membership: one pair, one revision, shared `set_state` for sync and direct HTTP,
Tag lifecycle codes (`TAG_MERGED` / `TAG_DELETED`), and a per-Folder
`folder-tag-options` projection. Merge and delete of a Tag advance Folder-tag
revisions the same way they advance Work-tag ones. Pending overlays never enter
the disposable cache; an unknown options base refuses the edit locally rather
than guessing revision zero.

### Moving a folder is a field, not a structure

The hierarchy is a parent pointer on one row, so a move changes exactly one
value. Modelling it as an aggregate would make an unrelated rename conflict with
it, which is the opposite of what a per-field unit exists to give. Acyclicity
stays canonical: only the server sees the whole tree.

A title is unique WITHIN ITS PARENT, so `title` and `parent_id` cannot be judged
apart -- a move can collide with a sibling exactly as a rename can, and
`set_field_on_conn` evaluates both whichever one is being written. The ordinary
PATCH applies `title` before `parent_id` for the same reason: renaming first
avoids colliding with a sibling the folder is about to leave behind.

### Which folder a Work is in is a field on the WORK

A Work is in at most one folder -- `move_work_to_folder` clears and reassigns in
one step -- so this is a scalar rather than membership of a set. Filing, moving
and clearing are one operation with different values, and `''` means "in no
folder". Filing it back where it already was leaves no intent at all.

Its acknowledgement carries the folder's TITLE, because a cached Work detail
renders it and a client whose folder catalogue does not hold that folder could
not build the row without it.

### Deletion stays empty-only

`FOLDER_NOT_EMPTY` and `FOLDER_HAS_SUBFOLDERS` are the canonical rules,
unchanged. Deleting cancels every unsynchronized operation naming the folder
that was never attempted -- including a Work filed INTO it, which matters twice
over: the filing is work the deletion destroys, and it would make the deletion
fail, because a folder holding files is protected.

### What a pending change reaches, and what an acknowledgement does

A pending creation, rename, move or deletion is an overlay over the durable
queue and is never written into the acknowledged cache. A pending filing reaches
the file's own page, every card that names its folder, and the folder page's own
file list -- but only where this device already holds a row for the file: the
operation names an id, the page renders a card, and inventing one would put a
value in front of the user that nothing canonical ever said.

`work_count` is deliberately NOT adjusted for a pending filing. The count moves
between two folders and the catalogue projection cannot know which folder a file
is leaving; a number this device cannot compute correctly is better left as the
last one the server stated.

On acknowledgement the hierarchy is PATCHED rather than dropped -- the Folder
Library is PRKS's home route, and discarding it would land an offline launch on
an empty library. A rename's answer NAMES the member Works, so exactly those
snapshots are staled. Among the browse projections only Recently added carries
`folder_id`; Progress and File types never render a folder, so staling them
would cost the user their offline browse pages for a value neither shows.

## Playlists (3G)

Five shapes, and the first family whose central decision is an AGGREGATE.

| Operation | Shape | Conflict unit | Base revision |
| --- | --- | --- | --- |
| `CREATE_PLAYLIST` | construction | the playlist | none |
| `SET_PLAYLIST_FIELD` | scalar mutation | one field | `playlist-field/[playlist, field]` |
| `SET_WORK_PLAYLIST` | scalar mutation of the WORK | the Work | `work-playlist/[work]` |
| `REORDER_PLAYLIST_ITEMS` | aggregate | the whole order | `playlist-order/[playlist]` |
| `DELETE_PLAYLIST` | destruction | the identity | none |

### The order is an aggregate, not racing positions

An order is not a collection of independently racing `position` values. Two
devices that each dragged one video have produced two WHOLE orders, and merging
them index by index would arrive at a third that neither of them chose. One
revision covers the structure, so the second drag to arrive conflicts and the
user decides.

That makes coalescing straightforward and merging impossible, which is the right
way round: a second drag on the SAME device replaces the first, because both
describe one decision -- "this is the order" -- and the later one is what the
user is looking at.

The conflict result carries COUNTS, never the two orders. A long playlist's ids
would not fit `MAX_RESULT_BYTES`, and the client re-reads the playlist to show
what the server has. `MAX_ITEMS` (1000, mirrored as `PLAYLIST_MAX_ITEMS` in
local-store.js) is what a single envelope can carry -- an order travels as one
payload, which is exactly what makes it an aggregate.

Reordering is not a membership change, on either side: an id the playlist does
not hold is ignored, and one it holds that the order omitted keeps its relative
place at the end. That is the rule `reorder_playlist` has always applied, and a
second one would make the same drag mean two different things.

### A drag is measured from one order pair

The order and its revision come from two reads (the detail and
`/api/playlists/{id}/sync-state`), so they are a base only when this device
read them as one pair. Online, `prksAcknowledgedPlaylistOrder` reads the
revision, the detail and the revision again; the pair counts only when the
revision did not move, and it is kept as `playlist-order-base`. Offline, the
base is that kept pair, and only while the cached detail the page shows holds
the same order. Two separate cached reads could put a newer order beside an
older revision, and the drag would conflict with an order the user already
saw. The reverse could overwrite a reorder the user never saw. The ACK of
this device's own reorder moves the pair along it, also when a newer read
holds the revision (#1465). An answer with no order (a playlist longer than
the server echoes) names no pair. The pair and the cached detail go when
that answer changed the order or its revision is above the operation's base
(another device's identical reorder made it first), and a later verified
online read prepares the next pair. A no-change answer with no order at the
operation's base keeps them. The ACK of any video's move between playlists
drops every kept pair, because each order revision moved by an amount the
device cannot state. Each time the playlist page opens from the server it
reads the pair again (`prksPreparePlaylistOrderBase`) and does not wait for it,
so a drag made after the device goes offline still has a base. The pair is
kept only when it holds the order of the detail the page rendered: another
device's reorder read after the render is not the page's, and a drag from
the rendered order MUST NOT be measured from it. Opening Edit reads the record as
well but keeps no order pair: Edit does not repaint the page's order, so the
order it reads may be one the page never showed.

### Which playlist a video is in is a field on the WORK

A video is in at most one playlist -- `add_work_to_playlist` has always deleted
any other membership first -- so this is a scalar rather than membership of a
set. Adding, moving and removing are one operation with different values, and
`''` means "in no playlist". Putting it back where it already was leaves no
intent at all.

Modelling it from the playlist's end would have made moving one video between
two playlists a change that neither playlist's revision described. Because a
membership changes the contents of up to two playlists, it advances BOTH of
their order revisions as well -- without that, a reorder made before the move
would still look current.

Its acknowledgement carries the playlist's TITLE, because a cached Work detail
renders it and a client whose playlist catalogue does not hold that playlist
could not build the row without it. It names only the playlist the video
joined, and neither order revision, so the client drops every cached
playlist detail, order revision and order pair before the row retires. A
no-change answer at a revision above the operation's base means another
device made the same move first, and the client drops them all the same.
A sweep of a whole kind fences it first: a read that started before the
sweep cannot cache its answer after it, and when the sweep fails no record
of that kind is served until a later sweep of it commits.

A Playlist rename stales the cached Work of each member. Its acknowledgement
does not name them: the client drops the Works the cached detail lists and
every cached Work whose `playlist_id` is that playlist, since the detail may
be gone or older than a video's move into it (#1465). A cached Work that
names another playlist, or none, and was read after the detail was stored
stays: the detail is older than its move out, and the Work does not show this
title. It is rewritten in the same unit, so its key is fenced: it may have moved
back since. A Work read before the detail may predate a move in, and a cached
membership state that disagrees with the Work and was not stored before the
Work's read says it moved since: either Work is dropped. A membership state
stored before the Work's read does not outrank it. Each other Work is fenced
before it is dropped: a Work read that started before the acknowledgement
cannot cache the old title after it, and a Work that could not be dropped is
served by no read before the retry.

### A Work page follows its Folder and Playlist

Both memberships are one value of the Work, and the open page of the Work
shows them the same way. `prksShowPendingWorkPlacement` shows the choice after
the durable write. An acknowledgement keeps it
(`prksApplyWorkPlacementAck`), and the Playlist card then reads the place of
the video in the list. A refused move is no pending value: the page reads the
Work again, shows the place the server has, and names the refusal at the top.

### A video's title is not a Playlist field

Renaming a video from inside a playlist page changes a Work, and goes on using
the Work metadata family and its revision. A Playlist-specific title mutation
would be a second, non-revision-aware path to the same column -- exactly the
contract every milestone since 2D has been removing.

### Deletion is not protected, and takes its memberships with it

Unlike a Folder, a Playlist holding videos is NOT refused: its items are
memberships, not the videos themselves, and the videos survive it. Every member
Work's membership revision advances, so a device holding "this video is in that
playlist" can discover it was overtaken.

Deleting cancels every unsynchronized operation naming the playlist that was
never attempted -- including a video added TO it, which is work the deletion
would only undo. A new Work that waits for the creation of an unsent Playlist
is not cancelled: the creation is sent, then the Work, then the deletion. The
deletion is held only while such a Work can still be sent.

The client finds the released members the same way as for a rename: the
cached detail, and every cached Work or membership revision that names the
playlist. It clears each Work's playlist and drops its membership revision
(#1465).

### `DELETE_PLAYLIST` is offered from Playlist detail

`DELETE /api/playlists/{id}` and the durable `DELETE_PLAYLIST` family share one
boundary. Playlist detail shows **Delete playlist** in the page header. The
confirm copy states that member videos stay in the library; only the playlist
identity and its order are removed. The control stays live offline because the
decision is durable.

### Playlists have never been unique by title

Two playlists may share a name, so there is no `TITLE_TAKEN` here. Inventing one
would refuse something the ordinary endpoint accepts.

### What a pending change reaches, and what an acknowledgement does

A pending creation, edit, membership, drag or deletion is an overlay over the
durable queue and is never written into the acknowledged cache. A pending
membership reaches the video's own page, the card that names its playlist, and
the playlist page's own list -- but only where this device already holds a row
for the video, for the same reason the Folder family gives.

`item_count` is deliberately NOT adjusted for a pending membership. The count
moves between two playlists and the catalogue projection cannot know which
playlist a video is leaving. A playlist created here is the exception: its count
is genuinely zero, because nothing the server holds can be in a playlist it has
never heard of.

On acknowledgement the catalogue is PATCHED rather than dropped. A reorder's
answer names the order the server ended with, when the playlist is short
enough for the server to echo it, and the cached detail is reordered in place.
An answer with no order that moved the order drops the detail instead, as
the order pair section above says. A rename stales the member Works, found as the membership section
above says. A deleted playlist releases the Works found the same way and the
membership state of each Work whose state still names it; a Work whose state
names another playlist keeps that base.

### What stays online-only

Two Playlist surfaces still read the server, and neither can be answered from
anything this device holds: the "Add video" search reads the whole Works
catalogue, and the Work card's playlist picker reads the Playlist catalogue.
Both only disable a SEARCH. Every decision those searches lead to is durable,
and Clear -- which names no playlist at all -- is live offline.

## Concepts (3H)

Five shapes, and the one non-obvious split is forced by what the ordinary
endpoint already did.

| Operation | Shape | Conflict unit | Base revision |
| --- | --- | --- | --- |
| `CREATE_CONCEPT` | construction | the concept | none |
| `SET_CONCEPT_FIELD` | scalar mutation | one field (`description`) | `concept-field/[concept, field]` |
| `SET_CONCEPT_IDENTITY` | aggregate | the name AND the aliases | `concept-identity/[concept]` |
| `SET_CONCEPT_PARENTS` | aggregate | the whole parent set | `concept-parents/[concept]` |
| `DELETE_CONCEPT` | destruction | the identity | none |

### The name and the aliases are one decision

Renaming a Concept is not a field write. When the normalized key changes,
`update_concept` inserts the OLD name into `concept_aliases`, because every note
that already says `[[concept:Old Name]]` must go on resolving. So a rename
*writes into the alias set*, and both are matched by one uniqueness rule --
`resolve_concept_key` searches name-or-alias over a single normalized space.

Splitting them would let a rename and an alias edit each think it owned a value
the other was changing, and the loser's half would vanish silently. They share
one revision, exactly as a Folder's title and parent could not be judged apart.

`description` is the only column left that is not part of identity, so it is the
only FIELD.

### Each editor pins the base it opens on

The Definition editor on the page, the alias prompt and the Rename prompt each open a
session that pins its base: `prksBeginConceptDefinitionEdit` for the
definition, and `prksBeginConceptAliasesEdit` for the identity, which both the
alias editor and Rename use. The session holds what the editor shows (the
unsent edit over the acknowledged value) and the revision that text was typed
on. A Save is measured from that base, or from a newer acknowledged one only
when it holds exactly what the editor showed. Otherwise the Save is refused as
changed elsewhere, and the editor reopens on the newer value with the user's
draft kept. A rename carries the alias set its session showed, so it keeps an
unsent alias edit. It does not replace a name that another tab or device gave
and that the prompt never showed. A row another tab queued after the session
opened is never replaced.

The session follows the unsent edit it showed. Acknowledged before Save, the
Save is measured from that acknowledgement. Refused, it is busy until the user
decides. Discarded after a refusal, or replaced by another tab, it is changed
elsewhere, and so is a Save whose shown row settled while no base can be read.
An acknowledgement that moved under it while it is still unsent keeps the row
on its own revision, so the server refuses it. The Save passes the store the
op_id of the row it was measured from while that row is still unsent, or none,
and the store checks it in the transaction that writes: a row that appeared or
left after the Save read the queue is refused, never replaced. A rename queues
the name its prompt showed as an alias, as the server keeps the old name, so two
unsent renames keep what the first kept. An alias save and a rename both need
their session. The store writer queues an identity as the
server stores it (`prksConceptIdentityRow`: canonical names, an alias whose key
the name or an earlier alias holds dropped, `_ALIAS_ORDER`), and the session
compares through the same rule, so an unsent row and its acknowledgement
compare alike.

### Identity does not converge; the hierarchy does

The two aggregates behave differently on purpose.

Two devices that gave one Concept different alias sets have made two claims
about what it IS, and the names happening to agree says nothing about the
aliases -- so a stale identity base conflicts whatever it carries.

Two devices that chose the same parents made the same decision, whatever order
they wrote them in -- so a stale hierarchy base whose SET matches converges.

### The hierarchy revision covers a Concept's own parents only

`SET_CONCEPT_PARENTS` advances the hierarchy revision of the child it edits.
A parent that joined or left the set keeps its revision: its own parents did not
change, so a waiting edit of them is not a conflict. Deleting a Concept advances
the revision of each of its children, because each one lost a parent. A parent
still shows its children from the same edges, so the acknowledgement drops the
cached page of both ends.

### There is no placeholder name

A Folder gets "Untitled Folder" and a Playlist "Untitled playlist". Sibling
Folders have different titles, so the New Folder form takes the first free
number ("Untitled Folder 2") and names it before the save. A Concept
does not: its name IS its identity, and inventing one would invent a key that
note resolution then has to honour. An empty name is refused as a malformed
envelope, on both paths.

### Deletion keeps its canonical protection

`CONCEPT_IN_USE` is unchanged: a Concept still named by canonical research notes
is refused rather than cascaded, because deleting it would leave notes pointing
at nothing. Deleting cancels every unsynchronized operation of the Concept
that was never attempted. Another Concept's parent set that names it is sent
first and unchanged: the server removes the edge only when the deletion
succeeds, so a refused deletion keeps every parent the set chose. The deletion
is held only while such a set can still be sent. A set's success is not a
prerequisite, so a conflicted, discarded or replaced set, or one stuck behind a
refused prerequisite, does not hold the deletion back. A stuck set stays
queued for the user to resolve. When the deleted Concept was created on this device
and never sent, the set only loses that parent, and a set left equal to its
base is cancelled. A Project link to that Concept is cancelled with it.

### What a pending change reaches, and what an acknowledgement does

A pending creation, definition edit, rename, alias edit, reparent or deletion is
an overlay over the durable queue and is never written into the acknowledged
cache. A pending rename reaches the vocabulary (re-sorted, because the endpoint
orders by name), the Concept's own page, and every chip that names one. A
pending reparent reaches BOTH ends -- the child gains a parent and the parent
gains a child -- but only where this device holds a row for the other end; a
Concept whose name it cannot know is left out rather than invented.

On acknowledgement the vocabulary is PATCHED: a creation and a rename both state
the stored row exactly. A definition or identity acknowledgement patches the
catalogue and the detail only where it proves them current. A catalogue or
detail read after the operation may hold a newer value (#1425), and is dropped
instead. A new name or alias set can change which Research Notes name the
Concept, so it drops the Concept's own detail too, which lists those notes, and
leaves their count out of the patched catalogue row.
A reparent answers with ids, not the names a rendered hierarchy needs, so the
affected Concept *details* are dropped too. Both keep the catalogue, because an
offline device must not lose its Concept list to them.

**Graph is a projection, and is treated as one.** A new name or alias set can
change which Research Notes name the Concept, so it fences the snapshot: only
the server can resolve the references again. A
creation cannot patch a snapshot the server computed before the Concept existed,
so the snapshot is fenced instead -- a node is never synthesized from a domain
cache, because that would show a graph nobody computed. A reparent fences too:
edges are structure, and the projection has its own rules about them. A
definition edit touches the Graph not at all.

### One construction primitive

The ordinary `POST /api/concepts`, the durable `CREATE_CONCEPT` and
research-note auto-creation all construct through
`concept_rules.insert_concept_on_conn()`, so there is exactly one answer to what
a legal Concept is. Note auto-creation reuses the database primitive, never the
operation handler: resolve-then-construct stays a higher-level workflow inside
the caller's note-save transaction.

## Notes

| Operation | Shape | Conflict unit | Base revision |
| --- | --- | --- | --- |
| `CREATE_NOTE` | construction | the note | none |
| `SET_NOTE_FIELD` | scalar mutation | one field | `note-field/[note, field]` |
| `DELETE_NOTE` | destruction | the identity | none |

The fields are `title` and `text`. Nothing joins them: a title has no
uniqueness rule, so a change of the title never conflicts with a change of the
text. `CREATE_NOTE` mints an `N-` id with 128 random bits, so a new note can be
linked to a Project before the server knows it.

A free note has no HTTP write route. Every change goes through the outbox.

`DELETE_NOTE` depends only on the creation of its note. An edit that was already
sent must be answered first, but a refused edit does not hold the deletion.

## Positions (3I)

Three shapes, and deliberately the smallest domain yet.

| Operation | Shape | Conflict unit | Base revision |
| --- | --- | --- | --- |
| `CREATE_POSITION` | construction | the position | none |
| `SET_POSITION_FIELD` | scalar mutation | one field | `position-field/[position, field]` |
| `DELETE_POSITION` | destruction | the identity | none |

### Why `name` and `description` are NOT an aggregate

This is a reading of the schema, not a default. Unlike a Concept, a Position's
name is subject to no uniqueness rule -- `positions.name` carries no UNIQUE
constraint and `create_position` performs no lookup -- renaming one writes
nothing else, and `update_position` already applied the two columns
independently. There is no second value whose meaning changes when the name
does, so nothing forces them into one judgement, and joining them would make an
unrelated description edit conflict with a rename.

Compare the Concept identity aggregate, where a rename genuinely *does* write
into the alias set. The test of an aggregate is whether one value's meaning
depends on the other, not whether they are edited by the same form.

### Ids are permanent so an Argument can target a new Position

`CREATE_POSITION` mints a collision-resistant `P-` id, so a Position created
offline can become an Argument's target before any server has heard of either.
Ordering is the generic `depends_on` DAG's job; no Argument code special-cases
it. Persons and Positions share the `P-` prefix, which is exactly why the
entity TYPE is registered with the operation rather than inferred.

### Deletion keeps its canonical protection

`POSITION_IN_USE` is unchanged: a Position an Argument still targets is refused,
because deleting it would leave that Argument aimed at nothing. The deletion is
a tombstone, so a refusal makes the Position visible again. A queued Argument
that targets the Position is sent first, and the deletion is held only while
such an Argument can still be sent.

### What a pending change reaches

A pending rename reaches the Position list and detail, every Argument target row
that names it, and the picker used when choosing a target. It also reaches an
existing Research Graph node's LABEL -- and only the label. A Position the
snapshot does not contain is never synthesized, and no edge is drawn: the
projection decides its own structure.

On acknowledgement, a RENAME fences the Arguments domain, because a cached
Argument embeds the name of every Position it targets and this device cannot
know which Arguments point here. A description edit reaches none of that, and is
patched in place. The acknowledgement writes the text the server stores
(`position_rules.canonical_wire`: a name as Python's `" ".join(name.split())`,
a description as typed), not the payload.

### The base is a pair read together

`updatePosition` has no edit session: it reads its base when it saves.
Online, `prksAcknowledgedPositionBase` reads the revisions, the record and the
revisions again, and keeps each field whose revision did not move as one
value/revision pair in `position-edit-base`. A Position page the server answered
prepares the pair, unless the cached pair already holds the same values.
Offline, two cached reads are not one snapshot, so the base is that pair, and
only where the cached detail shows its value. A Save of a field with no known pair is refused as changed
elsewhere. An acknowledgement of this device's own write moves the pair along
it, also when a newer read holds the field (#1465).

## Arguments and Stances (3J)

Arguments and Stances are one entity family (`kind` distinguishes them) with
five semantic operations:

| Operation | Shape | Conflict unit | Base revision |
| --- | --- | --- | --- |
| `CREATE_ARGUMENT` | construction | the Argument | none |
| `SET_ARGUMENT_FIELD` | scalar mutation | one of `name`, `kind`, `main_text` | `argument-field/[argument, field]` |
| `SET_ARGUMENT_SOURCES` | ordered aggregate | all source Works/pages | `argument-sources/[argument]` |
| `SET_ARGUMENT_TARGETS` | ordered aggregate | all Position/Argument targets and verdicts | `argument-targets/[argument]` |
| `DELETE_ARGUMENT` | destruction | the identity | none |

### A field base is a pair read together

The Argument editor pins its base when it opens. Edit builds the form from the
detail the page shows, then `prksPrepareArgumentEdit` returns a session that
holds that form and the base read then. While connected, the base read takes
the revisions, the record and the revisions again, and keeps each field and each
list (sources, targets) whose revision did not move as one value/revision pair
in `argument-edit-base`. A field or list whose revision moved has no pair.
Offline, a field's or list's base is that pair, and only where the cached
detail shows its value: the revisions read alone never form a base. A Save writes only the fields and lists that the draft changes from
the form the editor opened on, each measured from the pinned base. A changed
field or list is refused as changed elsewhere unless a base proves what the
form showed. With no unsent row, that is a pair holding the shown value: the
pinned pair, or the acknowledged pair read at Save, so an edit that was pending
when Edit opened and was acknowledged before Save still saves. With an unsent
row, the row must still hold the shown value and is measured from its own base
revision; a row that is syncing or in conflict is busy, and a row another tab
replaced or a conflict that was discarded no longer proves the form. Only the
row the form opened on, or one this session wrote, proves the form: another
tab's row that holds the shown value by coincidence proves it only where the
pair at that row's base revision holds the shown value too. Every changed unit
is proved before anything is written: when one cannot be, the Save writes
nothing. Once all are proved, each is written in turn, and a writer that fails
leaves a partial Save. After a
partial Save the session records each unit it wrote, so a retry sends only
what failed. Lists are compared through the store writer's own row rules
(`prksArgumentSourceRow`, `prksArgumentTargetRow`: ids and pages stripped),
and a field's proof through `argument_rules.canonical_wire`, so a row the
writer canonicalized still proves the form that showed it. Each unit carries
the stamp of the unsent row it was measured from (its op_id, base revision and
payload), or none, and the store writer checks it in the transaction that
replaces the row: a row another tab queued or changed after the Save read the
queue is refused as changed elsewhere, never replaced. A source row a pending
Work deletion waits on keeps its op_id when another tab changes it, so the
op_id alone would not show the change. When the read at Edit failed, the
session holds the form with no base: a Save measures each changed unit from a
pair read at Save, and refuses a unit no pair proves, so a draft typed while
offline saves after reconnecting. A record read while Edit opens can be newer than the form, and a field the user
left as shown is then not written over it. A field acknowledgement writes the
text the server stores (`argument_rules.canonical_wire`) and moves the pair
along this device's own write, also when a newer read holds the field. A list
acknowledgement moves the list pair the same way, with the rows the write sent.

### Construction is atomic

`CREATE_ARGUMENT` mints the permanent distributed `A-` id and contains the
initial scalar state, sources, and targets. Create Response therefore targets
its parent in the construction envelope, and Create from Work cites that Work
in the same envelope. Splitting those flows into later aggregate operations
would permit a standalone Argument that never represented the user's intent.
The server uses a savepoint around row creation and connection validation: an
invalid initial source or target refuses the operation and leaves no row.

Targets remain one logical aggregate even though the database stores Position targets
and Argument targets in two tables. `_replace_targets_on_conn()` replaces both
halves together. Sources and targets are ordered: reordering identical entries
is a real change. An unsent A→B→A edit cancels; after an operation may have been
sent, its envelope is immutable and later intent becomes a dependent operation.

### Dependencies and effective state

A construction may depend on a pending Position construction and on pending
Argument constructions named by its targets. This supports the real chain
Position P → Argument A targeting P → Argument B targeting A. Terminal failure
propagates as `DEPENDENCY_FAILED`; descendants do not wait forever. There is no
invented Work-construction dependency while offline Work creation does not
exist.

When a canonical `CREATE_ARGUMENT` is refused, its dependent field/source/
target operations are marked with a terminal `DEPENDENCY_FAILED` conflict
(including after a reload). This is essential for independent Work deletion:
a never-runnable source replacement cannot keep the Work-delete ordering
barrier pending forever. The rejected creation and its edits remain available
for Diagnostics, not silently discarded.

The UI keeps acknowledged base, effective overlay, and editor draft separate.
It enqueues only scalar fields or aggregates changed relative to what the editor
showed. Thus an untouched conflicted `main_text` cannot block a name save, and
merely opening and saving a form produces no operation. A cached acknowledged
entity without cached revision state is an unknown base, never revision zero.

Pending construction, field, source, target, and deletion state overlays the
index and detail routes before kind filtering. Names also overlay Position
target rows, Argument targets/responses, pickers, and existing Research Graph
nodes by `record_id`. Pending structural changes fence the Graph projection when
the cached snapshot cannot be patched exactly; they never manufacture nodes or
edges. Pending deletes stay tombstoned through transport failure, while named
canonical refusals such as `ARGUMENT_IN_USE` and `ARGUMENT_TARGETED` restore the
acknowledged record and remain visible in Diagnostics.

## Research Projects (3K)

Three record kinds. Each is one aggregate on the revision its detail carries.

| Operation | Shape | Conflict unit | Base revision |
| --- | --- | --- | --- |
| `CREATE_PROJECT` | construction | the Project | none |
| `SET_PROJECT_FIELDS` | aggregate | the Project's fields | `research_projects.revision` |
| `DELETE_PROJECT` | destruction | the identity | none |
| `CREATE_PROJECT_QUESTION` | construction | the question | none |
| `SET_PROJECT_QUESTION_FIELDS` | aggregate | the question's fields and parent | `research_questions.revision` |
| `MOVE_PROJECT_QUESTION` | relationship element | one question's place | none |
| `DELETE_PROJECT_QUESTION` | destruction | the identity | none |
| `CREATE_PROJECT_LINK` | construction | the link | none |
| `SET_PROJECT_LINK_FIELDS` | aggregate | the link's role, locator and note | `research_project_links.revision` |
| `MOVE_PROJECT_LINK` | relationship element | the Passage a link names | none |
| `DELETE_PROJECT_LINK` | destruction | the identity | none; the Undo of a new link sends its first revision, and a link that changed since stays (`link_kept`) |

The entity types are `project`, `project-question` and `project-link`. A
question or link operation names its Project as `payload.project_id`. The
rules are `backend/domain/projects/sync_rules.py`; the decisions are
`backend/domain/projects/operations.py`.

### Why each record is one aggregate

One Save of a form is one judgement. A link's role and locator are one
identity: the Project holds one link per question, role, record and locator.
A question's state and its resolution are read together. The Project detail
carries each record's values and its `revision` in one read, so an edit takes
its base from the read that showed the form. No second read can pair newer
revisions with older values.

An edit sends only the fields the user changed, as `payload.fields`.
The decision table is the shared one:

- A base above the stored revision is `FUTURE_REVISION` (400).
- A base below it is `REVISION_CONFLICT` (409) when a sent field differs from
  the stored value. The result names those fields as `fields` and the stored
  revision as `current_revision`. It carries no value.
- Otherwise the edit acknowledges with `changed` and `server_revision`. An
  edit whose values are already stored acknowledges `changed: false` at any
  older base.

The record's revision is a table column, not an `entity_revisions` scope.
The HTTP edit names the same column as `base_revision`, so both paths
advance one counter and an edit on one path conflicts with a stale edit on
the other.

### A move names its neighbour, and needs no base

`MOVE_PROJECT_QUESTION` puts one question after `after_question_id` in its
list, or first when that is null. The list is the questions under the
question's parent, of `kind` when the payload names one. The server reads the
list under the Project lock. Moves of different questions from two devices
both apply. `ORDER_CHANGED` (409) refuses a move when the list does not hold
both questions: the neighbour was deleted, or one of the two has another
parent or kind now. The moved questions keep the places their list holds in
the Project's order.

### A link moves to a correcting Passage

`MOVE_PROJECT_LINK` points a link to a Passage at `passage_id`, a Passage
whose `corrects_passage_id` is the link's Passage. The role, question, locator
and note stay. The server reads the link and the Passage under the Project
lock. A link to another record kind is `INVALID_TARGET` (400). Any other
Passage is `NOT_A_CORRECTION` (400). A link to that Passage with the same
question, role and locator is `DUPLICATE_LINK` (409). A link that names the
Passage already acknowledges `changed: false`. The operation waits for the
link's creation and for the correcting Passage's creation. Its local context
keeps the reference the page moved (role, question, Project title and
state), so the correction lists the link before this page reads its Project.
A waiting link creation is compared by the Passage its queued moves name: a
new link to the earlier Passage is queued, not merged into the moved one.
A link, its question or its Project that waits for deletion cannot move
(`entity_deleted`). A move queued before such a deletion lists nothing.
A refused move fails the operations that wait for it. A link edit queued
after a waiting move is a new operation: it does not join an edit queued
before the move. It waits for the moves and the edits of the link queued
before it. Its base is the revision the page read plus one for each of them.
An answer with `changed: false` takes its one back: a move to the Passage the
link already names does not raise the revision. Any other rise of the
revision is an edit from another device, and the server refuses the stale
edit.

### Ids are permanent, and dependencies are the generic DAG

A device mints `RP-`, `RQ-` and `RL-` ids. A question made offline names a
Project made offline, a subquestion names its parent, and a link names its
question; each operation lists the creates it needs in `depends_on`. A create
of an id the Project holds acknowledges `changed: false`. An id held by
another Project or Library is refused unledgered (`FORBIDDEN`).

A link create for an identity the Project already holds acknowledges
`changed: false` and names the stored link as `stored_link_id`. The server
finds the identity before it checks the id, so this also holds for an id
that another Project holds. The same identity with a note that is not empty
and differs from the stored note is `DUPLICATE_LINK` (409). An empty note
acknowledges and keeps the stored note.

### Deletes, cascades and merges

A delete of a record that is gone acknowledges `changed: false`, also when
its Project is gone. Deleting a Project deletes its questions and links.
Deleting a question deletes its subquestions and their links. Deleting a
linked record deletes the link.

An operation that arrives after its record was deleted answers by kind:

| Operation | Answer |
| --- | --- |
| an edit or a move | `ENTITY_NOT_FOUND` (404) |
| a question or link create in a deleted Project | `PROJECT_NOT_FOUND` (404) |
| a link create under a deleted question | `QUESTION_NOT_FOUND` (404) |
| a link create to a deleted record | `TARGET_NOT_FOUND` (404) |
| a delete | acknowledged, `changed: false` |

A Work merge moves the links of the Work merged away onto the Work kept and
advances each link's revision. A link edit made before the merge is then
`REVISION_CONFLICT` when a submitted field differs from the stored value,
and acknowledges `changed: false` when none does. A link that equals a link
of the Work kept is removed by the merge; an edit of it is
`ENTITY_NOT_FOUND`. A link create that names a Work merged away is
`WORK_MERGED` (409) with `target_work_id`, never a link to the Work kept.
The protocol decides this before it checks the dependencies of the
operation, and after the Project lock, the order the HTTP add takes the two
locks.

The other refusals are the domain's own codes in upper case:
`PARENT_NOT_FOUND`, `PARENT_CYCLE`, `TOO_MANY_QUESTIONS`, `TOO_MANY_LINKS`,
`INVALID_ROLE` and `INVALID_LOCATOR`. Each is decided before the first
write, so a ledgered refusal stores nothing.

### The browser: one write path, a cache that is never optimistic

The Project pages write only through the durable store
(`createProject`, `createProjectQuestion`, `saveProjectRecord`,
`moveProjectQuestion`, `createProjectLink`, `deleteProjectRecord` in
`frontend/js/local-store.js`). No page calls a write route. A change made
online and a change made offline take the same path.

The offline entity cache holds what the server acknowledged:

| Cache entry | Value |
| --- | --- |
| `project` / `<project id>` | the Project detail |
| `project-index` / `all` | the list rows |
| `project-references` / `<type>:<id>` | the links that name one record |
| `research-graph-projects` / `snapshot` | the Research Projects layer of the Research Graph |

`frontend/js/project-state.js` applies the unacknowledged operations to those
values for display (`prksEffectiveProjectDetail`, `prksEffectiveProjects`,
`prksEffectiveProjectReferences`). The cache never holds a pending change. A
refused operation is no part of what a page shows: the Project page lists it
with the text the user typed.

An acknowledgement goes through the shared ordering rule
(`prksSyncReconcile`). `prksPlanProjectAcknowledgement` and
`prksPlanProjectIndexAcknowledgement` decide for one held copy.
`reconcileProjectOperation` in `offline-runtime.js` applies the decision to
the cache as one ACK unit. The Project page applies the same plans to its
live copies and then reads again.

| Operation | Rule |
| --- | --- |
| An edit | The record's own `revision` orders it. A copy with a newer revision keeps its fields. A copy at the acknowledged revision, or one revision behind an answer with `changed: true`, takes the fields. Any other copy missed a write of another device and is dropped. |
| A delete of a Project or a link | It always applies. An id is never used again. |
| `DELETE_PROJECT_QUESTION` | The server deletes the question with what is under it when it runs the deletion. The answer names the question only, so a copy cannot prove which subquestions and links went with it. A copy that holds the question is dropped, and the list with it. An open page shows the copy without the question and what it held under it until it reads again. |
| A create | It applies to a copy read before the operation was queued. A copy that already shows it is kept. Any other copy is dropped. |
| `MOVE_PROJECT_QUESTION` | The server moves the question among the siblings it holds when it runs the move, and the answer carries no order. A copy that already shows the order is kept. Any other copy is dropped. An open page shows the move until it reads again. |
| `MOVE_PROJECT_LINK` | The answer names no field of the Passage the link now shows. A copy whose link already names the Passage, or holds a newer revision of the link, is kept. Any other copy that holds the link is dropped. An open page shows the Passage the page offered until it reads again. |
| `CREATE_PROJECT` with no cached detail | The detail is made from the payload. Its read order is the operation's. |
| `CREATE_PROJECT` after a read found no Project | A server read that finds no Project while its creation waits records `read_absent` on the queued creation (`noteProjectReadAbsent`). The read cannot tell "not created yet" from "created, then deleted elsewhere". The acknowledgement then asks the server once and carries the answer as `project_absent`, for the cache, for the open pages of this tab and for the tabs it is relayed to. Only a Project the server holds is made from the payload. Otherwise no detail and no list row is written, and the list is dropped. |
| `CREATE_PROJECT_LINK` answered `changed: false` | The server kept an equal link of another device. A copy that has not read that link is dropped and shows no link until it reads again: the kept link's note and revision are unknown. A pending reference on a record page shows under the kept id (`stored_link_id`). |
| `DELETE_PROJECT`, `DELETE_PROJECT_QUESTION` | The server deletes the links that other Projects hold to the deleted questions. Every cached Project and the cached list are dropped, and a read begun before the change is refused. |
| A list row's counts | An answer to an operation that changes counts checks the row against the cached detail. A row that counts as the detail does after the answer is kept. A row that counted as the detail did before the change takes the new counts, in a list read before the operation was queued. Any other row shares no baseline with the detail: the list is dropped. The list is also dropped when the same answer dropped the detail, and when no detail is cached and the answer says something changed. |

The reconcile marks the references domain changed when the operation adds,
removes or moves a link, or deletes a question or Project. A Work merge and a
Person merge mark it too: the links of the record that goes move to the
record that stays.

A Project detail holds the label and kind of each linked record. An
acknowledged delete, merge or label change of such a record
(`prksChangesProjectLinkTargets`) marks the `projects` domain changed in the
same ACK unit. A Work or Person merge that the page learns of marks it too.
The sweep drops every cached `project` and `project-index` entry that was
read before the change, and the cached Research Graph layer.

The Research Graph layer is its own domain (`research-graph-projects`). The
reconcile also marks it changed for each operation in
`prksProjectGraphChanges`: a Project create, edit or delete, a question
delete, and each link operation.

A Project can link a question of another Project. When a question or
Project is deleted, or a linked question or its Project is named again, the
reconcile marks the `projects` domain in the same ACK unit
(`fenceProjectsLinkingInto`). The cache cannot name the Projects that hold
such a link: the read of one can be on its way, in this page or in another.
The sweep drops every other cached `project` entry and refuses a read begun
before the change. The copy that the acknowledgement proved stays. A delete
also drops the list, because link counts changed.

A live page shows a dropped copy with the fields of the operation and the
revision the copy was read at, until it reads again. An edit from that copy
names a base the server can refuse.

A read that the server answers with not-found removes the cached Project.

`CREATE_PROJECT_LINK` can answer with another `stored_link_id`. Before the
operation is marked acknowledged, the reconcile calls
`renameProjectLink(from, to)`. The unsent edits and deletes of that link
then name the link the server kept. The same store transaction records
`stored_link_id` on the creation. An edit or delete queued while the
creation is still in the queue names the recorded id, and the pending
projection shows the link under it.

Store rules:

- A Save joins an unsent Save of the same record. It is refused
  (`scope_busy`) while a Save of that record is sent and unanswered.
- A record whose creation was never sent is cancelled with everything that
  waits for it. Nothing reaches the server.
- A delete carries no dependency. The queue sends in order, and a delete of a
  record that is gone acknowledges.
- A refused creation fails each operation that waits for it
  (`DEPENDENCY_FAILED`). Each keeps its payload.
- `REVISION_CONFLICT` stores the field names as `changed_fields`.
  `resolveConflict(op_id, true)` sends the same fields on
  `current_revision`.
- The store applies the server's text limits and counts code points
  (`tests/test_frontend_project_sync.py`).

Editor drafts use the editor recovery runtime (`prks-editor-recovery-v2`),
not the queue. Each open Project, question or link form is one lineage of
kind `project-record` on entity type `project`, entity id the Project id.
Its body is JSON: the record, its name, the typed text and the changed
fields. A Save puts the change in the durable queue, so the lineage is
discarded when its editor closes. The Project page lists only lineages
whose owner page is proven gone (`isAdoptable`), adopts one by
compare-and-set before it opens the form, and never restores a draft of an
earlier Library epoch.

`tests/browser/run_project_sync_selftest.js` runs the real store, runtime and
handlers against a model of `operations.py`: named cases, then generated
operation sequences with lost responses, reloads, a second device, and
linked records that are deleted or merged while operations wait.
`tests/browser/run_project_ack_order_selftest.js` checks the acknowledgement
rules on the real offline cache.

## Adding a family: the four shapes and what each must declare

The families that exist fall into a small number of shapes. New work should
reuse them *conceptually* -- the names below are descriptive, not a required
spelling, and a domain whose canonical API is shaped differently should follow
its API rather than the template.

| Shape | Examples | Conflict unit |
| --- | --- | --- |
| Construction | `CREATE_PERSON` | the entity; no base revision |
| Scalar mutation | `SET_WORK_METADATA_FIELD`, `SET_PERSON_METADATA_FIELD` | one field |
| Relationship / set membership | `ADD_WORK_TAG`, `REMOVE_WORK_TAG`, `ADD_WORK_PERSON_ROLE` | one pair |
| Aggregate / structural mutation | `SET_WORK_SOURCE` | the whole aggregate |
| Destruction | `DELETE_WORK`, `DELETE_PERSON`, `DELETE_FOLDER`, … | the entity |

The shape decides the conflict unit, and the conflict unit is the decision that
matters most: it is what the user will be asked to resolve. Getting it wrong is
not a detail that can be fixed later, because it is baked into every operation
already in a queue.

A new family must state each of the following before it is implemented. Most of
these have already cost a defect somewhere above.

1. **Semantic identity and scope** -- what `scope_key` addresses, and therefore
   what two devices have to be talking about before they have disagreed.
2. **Payload schema** -- exact keys, and what the envelope validator rejects.
3. **Acknowledged base and revision** -- where the value comes from, where the
   revision comes from, and what makes the base *unknown* rather than empty.
4. **Whether construction mints a permanent distributed ID** -- see
   *Entity identity*. No temporary local id is ever remapped to a server id.
5. **Dependencies** -- what this family may name in `depends_on`, and what the
   enqueue-time guard refuses.
6. **Coalescing** -- which unsent rows are rewritten, and what `A -> B -> A`
   leaves behind (the answer is nothing).
7. **What becomes immutable after the first send** -- an envelope that may have
   reached the server is never rewritten; a dependent operation is the only way
   to change its effect.
8. **Direct-endpoint parity** -- the ordinary online endpoint must share the
   canonical write boundary and advance the same revisions. Revisions record
   canonical history, not sync-endpoint history.
9. **The ACK result** -- and whether it fits `MAX_DURABLE_RESULT_BYTES`. A
   result the client cannot durably store is read as a failed sync and retried
   forever.
10. **Conflict and refusal codes** -- explicit per family; no generic fallback
    string. Diagnostics must be able to name the reason. The server handler
    declares them in `refusals`. The PostgreSQL tests fail on a code that is
    not declared, and `tests/test_frontend_sync_operations.py` fails on a
    declared code that the page does not take or explain.
11. **Lifecycle after deletion** -- what happens to pending operations naming an
    entity that no longer exists.
12. **Pending overlay** -- every surface the intent must reach before it is
    acknowledged, computed from the durable queue and never written into the
    acknowledged cache.
13. **Reconciliation** -- what an acknowledgement patches and what it
    invalidates, and why each.
14. **Affected cache and coherence domains** -- the generations and read models
    that go stale.

Use `sync_entity_revisions` wherever its generic `(scope_type, scope_id)` model
fits; a bespoke revision table needs a concrete reason the generic one cannot
serve. And keep domain handlers explicit: share the proven primitives --
dependency handling, distributed-id validation, envelope validation, projection
helpers -- not a generic CRUD engine that would have to guess every one of the
fourteen answers above.

## Offline Person creation (3B)

`CREATE_PERSON` has the same field contract as `POST /api/persons` and is the
one UI path online and offline. Construction is not mutation: `base_revision`
is null, and a replay of the same `op_id` is the ledger. A second envelope for
an id that already exists acknowledges the stored row without overwriting it.

The pending Person is an overlay on `people:index` and on Person detail, never
written into the disposable cache until acknowledgement. The role picker can
link that overlay Person; the link is a dependent `ADD_WORK_PERSON_ROLE`. After
reconnect the coordinator creates the Person, then the role, and the UI must
not roll back or duplicate.

This milestone does **not** add offline Work, Tag, Folder, Playlist or Concept
creation. Those reuse this identity and dependency machinery later.

## Deferred beyond the current milestone

No offline Tag creation/rename/merge/delete, Folder mutation, Work
creation/deletion, Playlist mutation, Concept editing or Research Notes
editing, and no synchronization for the Work fields still listed as deferred
below. No CRDT, multi-user sync, batching, server push or automatic lifecycle
retargeting.

Every user-editable Work metadata value is now local-first. What remains
outside `SYNCED_FIELDS` is not a field but an **identity**: `source_kind`,
`provider` and `provider_id` describe, together with `source_url`, which video
a Work *is* -- and `provider_id` outranks the URL when the viewer builds its
embed. Three field-scoped operations would let two ordinary edits reach "the
stored URL names video B while the viewer plays video A", and would ask the
user to resolve one decision three times. So they are owned by the
`SET_WORK_SOURCE` aggregate instead; see below and
[work-source-identity.md](work-source-identity.md).

`source_url` itself is in the registry, but **guarded**: a field-scoped write
is refused on a Work whose kind is explicitly video, because there it is one
spelling of that identity rather than provenance.

### Source transitions this milestone deliberately does not support

`SET_WORK_SOURCE` replaces one video with another, of the same site or another one, on an existing video
Work. It refuses, with `UNSUPPORTED_SOURCE_TRANSITION`, everything else:

| Transition | Status |
| --- | --- |
| video A -> video B | supported |
| A different URL spelling of the same video | a no-op: same identity, no revision |
| PDF -> video | **refused** |
| video -> PDF | **refused** |
| video -> no source | **refused** |

None of those has a UI, and none has defined product semantics for what should
happen to `file_path`, to which viewer renders, or to the PDF's own thumbnail
cache. They are refused rather than invented.

The registry is the authority on what synchronizes; this section is a note on
what is deliberately not a field.

## PDF annotations (V2 local-first boundary)

PDF annotation *metadata* is a durable family on already-available managed
PDFs. One annotation is one revisioned aggregate under scope
`pdf-annotation / [work_id, annotation_id]`:

| Operation | Role |
| --- | --- |
| `CREATE_PDF_ANNOTATION` | construction; initial revision 0 |
| `SET_PDF_ANNOTATION` | mutate geometry/type/content/page/color |
| `DELETE_PDF_ANNOTATION` | delete/tombstone; revision history retained |

Each payload names the PDF that the user annotated with `asset_id`, because
another client can make a different file of the Work its main file before the
operation arrives. The server writes to that file, or answers
`ENTITY_NOT_FOUND` when it is gone, and `main_file` in the result says whether
it is the main file. A client does not lay the intent over another file, and
patches the cached set only for the main file. An operation without `asset_id`
means the main file.

**Four ownership layers (do not collapse them):**

1. Canonical metadata — `annotations` table (`pdf_annotations.py`)
2. Durable unsynchronized intent — `prks-local-v2:<scope>` semantic ops
3. Disposable acknowledged snapshot — offline cache entity `work-annotations`
4. PDF bytes — materialized artifact in Cache Storage `prks-pdf-v3:<scope>:<epoch>` only

A mounted Work PDF runtime keeps two lists apart:

- `annotationCache` holds acknowledged server state only. Write bases and ACK
  patches read it. It MUST NOT hold pending intent.
- `annotationList` is the displayed list: acknowledged state with pending
  intent laid over. Only `renderAnnotationFallbackList` writes it. The drawer,
  popup, jump-to, search and hints read it. A write base MUST NOT come from it.

Offline mutation requires all of: usable cached PDF bytes, an acknowledged
annotation base on this device, and a writable durable store. Connectivity
alone must not disable editing when those hold, and must not enable it when
they do not. Pending `DELETE_WORK` refuses new annotation edits.

An acknowledged set is a write base only after the viewer shows it together
with the pending edits. This holds for a set from the server and for the cached
set, which the reader uses when it is offline or the server read fails. While
the viewer refuses the set, or the durable queue cannot be read, the PDF stays
readable and its markup is read-only. The next catch-up tries again.

PDF bytes are never placed in a durable operation. Semantic ACK must not wait
on a multi-MB PDF upload. Per-Work
`canonical_annotation_set_revision` vs `materialized_pdf_annotation_revision`
tracks lag (`ANNOTATION_MATERIALIZATION_STALE`); rebuild the PDF, never raise a
user-facing binary conflict.

A set revision does not name a document: a viewer that stays open while
another client replaces the PDF reads the new revision too. The snapshot
therefore names the document (`source_sha256`, the hash of the upload) and
its file (`file_path`). A stored rendering or a page numbering write keeps
`source_sha256`; a replacement changes it. A viewer that loaded that
`file_path` shows that document. A page MUST open the named document before it
projects the set, adopts byte-only markup or exports; until it opens, markup
stays read-only, through failed reads too, and the page tries again. It MUST
NOT open while the old viewer holds an unrecorded edit or an unsaved comment;
the page checks this again right before it removes the old viewer. A new
annotation that the device could not record keeps the old viewer open under the
status "Could not save locally". Reloading the page opens the new document and
drops that annotation. The new document opens also when the browser cannot store
it in the PDF cache. Byte-only
markup of the opened document is adopted as at the first open. `POST /api/works/:id/pdf` takes a
rendering only with the document it shows, and refuses another one
(`ANNOTATION_DOCUMENT_REPLACED`) under the Work and Asset locks. The page
labels belong to the document too: when another document opens, the page drops
the labels it shows and reads them again.

The viewer cannot draw every annotation kind (a stamp needs its image). Such
an annotation stays stored and listed, and it does not block the export of the
others. The server reads the `/NM` names in the exported bytes and keeps each
annotation of the set without one as `pdf_missing_annotation_ids`, with the
materialized revision. Bytes it cannot read in time list the whole set. The
PDF is then current but incomplete, and the online sync status MUST say so.
Offline, the status says Offline first; the next server read brings the list.

A PDF or annotation-set save changes the Work the page shows, so it calls
`markEntityChanged('work', id, { refill: true })`. The cached Work is dropped
and fenced like any canonical change, then re-read from the server the way a
Work dropped after an unproven ACK is, so the Work stays available offline.
Other `markEntityChanged` callers, which can name many Works, only drop them.

A page numbering save (`PUT /api/works/:id/page-labels`) makes the same call.
It also stales the browse, Folder, People and Person Group projections, as a
managed PDF save does. The server writes the numbering into the PDF after it
answers. A row that is read again before that write holds the earlier
`file_path` version and `file_size_bytes` until its next online read.

Legacy byte-only user markup is adopted into metadata
(`POST /api/works/:id/annotations/adopt`) without deleting metadata-only rows
and without adopting Links/widgets. The request names the document the viewer
shows (`source_sha256`). If the Work's document was replaced while the request
waited, the server refuses it with 409 `ANNOTATION_DOCUMENT_REPLACED` and stores
nothing. Markup then stays read-only until a new snapshot is shown. Full-list
`POST /api/works/:id/annotations` remains online-legacy compat only. It names the PDF
of the list (`asset_id`) and gets the same 409 when the Work has another PDF.

New PDF binary ingestion / replacement stays connection-required.

## Passages

`CREATE_PASSAGE`, `SET_PASSAGE_FIELDS` and `DELETE_PASSAGE` have a server
handler (`backend/sync/handlers/passage.py`). `docs/passages.md` gives the
payloads and the answers.

`CREATE_PASSAGE` is the first family that reads a file. A file with no saved
page labels is opened to read its page count and its native labels. That
read runs before the transaction (`Handler.read`). The handler compares it
with the Asset under the Asset row lock. When the page labels moved, the
operation runs again with a new read (`families.Reread`). After three
overtaken reads the server answers `SOURCE_CHANGED` and records nothing, so
the device can send the same operation again.

### Client

`frontend/js/local-store.js` queues the three operations. `frontend/js/passage-state.js`
holds the pending overlay, the durable writers and the sync handlers.

- `createPassage(capture)` mints the `PS-` id and sends every payload key.
  The Work and the page labels the device showed stay in `local_context`
  (`work_id`, `page_label_start`, `page_label_end`); the server derives its
  own. Labels that take more than 1,024 JSON bytes together are left out.
  The store refuses a capture that the server text, page and geometry
  rules refuse. Coordinates round like Python's `round(value, 3)`.
- A capture made from an annotation is sent after each waiting write of that
  annotation settles (`readyToSend`). An annotation id names an annotation
  only within its Work, so each of these rules compares the Work and the id. It names no operation id, because an
  edit replaces an unsent annotation write. A deletion of the annotation
  queued after the capture waits for the capture instead, so the server keeps
  the Passage and clears its annotation. A correction depends on the unsent
  capture it corrects.
- `savePassageTitle(passageId, title, observed, workId)` is one operation for
  each Passage. A second Save before the first is sent replaces it. The
  operation carries the oldest base revision of the Saves it replaced, so a
  Save from a stale editor is still refused by a record that moved on. A Save
  of the waiting title changes nothing. A title equal to the stored title, on
  the same revision, removes the operation. The title of an unsent capture
  depends on the capture and has base revision 0.
- `deletePassage(passageId, {work_id, label})` removes an unsent capture and
  its unsent title. For a recorded Passage it queues `DELETE_PASSAGE`. The
  deletion depends only on an unsent capture of that Passage. It is sent
  after each waiting title and correction of the Passage settles
  (`readyToSend`); a refused one does not hold it.
- An unsent capture made from an unsent annotation keeps that annotation: a
  deletion of the annotation then queues `DELETE_PDF_ANNOTATION` after its
  creation, so the server records the capture first. A repeated deletion
  returns that operation. A save of the annotation, such as Undo, removes it
  and keeps or replaces the creation. When the last unsent capture that
  kept them is deleted, the unsent creation and deletion go too.
- `deleteWork(workId)` keeps each Passage operation of the Work and each
  unsent annotation write that a waiting capture of the Work names. The
  server can refuse the Work deletion (`WORK_MERGED`) and keep the Passages,
  so their writes MUST NOT go before its answer. `DELETE_WORK` is sent after
  they settle (`readyToSend`); a refused one does not hold it. Only a Work
  that never reached the server drops them. Titles and deletions of the
  Work's Passages are refused while the Work deletion waits.
- `prksEffectiveWorkPassages(rows, operations, workId)` is the list a page
  shows: the rows last read, the waiting captures (`pending: true`), the
  waiting titles, without the Passages whose deletion waits. A waiting capture
  has its time in the server form (UTC, `YYYY-MM-DD HH:MM:SS`), so it sorts
  among the rows of the server. A refused
  operation changes nothing in the list. A list that was never read stays
  unread.

The cache kind `asset-pages` holds the answer of `GET /api/assets/{id}/pages`
by Asset id (`prksReadAssetPages`). The reader takes `base_document_version`
from it, so a capture is possible without a connection after one read. The
reader uses an answer only when its `content_url` names the bytes that the
viewer shows. The reader reads again after the server stored the viewer's own
export, because that export has another `content_url`. An old answer is safe:
the reader does not use it, and the server refuses a capture that names
another document.

`prksPassageSourceChanged(workId, assetId)` drops the cached `work-passages`
of the Work, and the `asset-pages` of the file when `assetId` is given. Each
list of the Work then reads again (`prksWatchPassageSources`). The page-label
editor calls it after a save. The reader calls it when it loads other bytes
of the file.

The cache kind `highlights` holds the first 200 rows of `GET /api/highlights`
without a search, by scope: `work:W-…`, `folder:F-…`, `project:RP-…` or
`library`. Without a connection the tab Highlights searches these rows and says
so. The acknowledgement of an annotation operation patches the comment, the
color and the meaning in every kept list, or removes the row; the text of a
highlight that moved becomes unread, because only the server reads the PDF. A
list read after the operation that does not agree is dropped. A deleted or
merged Work drops all of them.

The cache kind `work-passages` holds the answer of `GET /api/works/{id}/passages`
by Work id (`prksReadWorkPassages`). It is one of the Work kinds, so a deleted
or merged Work drops it.

| ACK | Cached list |
| --- | --- |
| `CREATE_PASSAGE`, `changed: true` | A list read before the operation takes `passage` in the server order. The Passage that it corrects names it last in `corrected_by`. A list read later that lacks the Passage is dropped. |
| `CREATE_PASSAGE`, `changed: false` | A list that lacks the Passage is dropped. The answer carries no Passage. |
| `SET_PASSAGE_FIELDS` | A row one revision behind the ACK, read before the operation, takes the title and the revision. A row at or after the ACK revision is kept. Every other list is dropped. |
| `DELETE_PASSAGE` | The row is removed. No other row names it in `corrects_passage_id` or `corrected_by`. |

The fields that the server derives from the file (`source_state`,
`asset_state`, the current page labels, `annotation_id`) change with the file
and not with a Passage operation. A cached list shows them as last read.

Every refusal is kept in the queue with its payload. Diagnostics names it and
gives the reason. `SOURCE_CHANGED` needs a new capture on the document the
file holds now, so the device does not send the operation again by itself.
A refused capture is never recorded. Each waiting operation that names it ends
with `DEPENDENCY_FAILED`, and the store refuses a new one.

The store rounds each rectangle coordinate to three decimal places, as the
server does, before it checks the corners. The payload carries the rounded
values.
