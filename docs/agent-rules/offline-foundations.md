# Offline / PWA foundations

This is the shared implementation contract for current PRKS offline/sync work. Read it for any change that touches offline behavior, durable local intent, service-worker behavior, client caches, reconciliation, or synchronization. Then use `docs/agent-rules/offline-pwa.md` / `docs/agent-context/sync-map.md` to load only the relevant domain-specific leaf rules.

**Architecture status:** these are the shared rules for the offline/sync implementation that exists today. Preserve them while changing those paths, but do not treat the current browser synchronization model as the permanent target for every PRKS client. Roadmap #310 may deliberately replace parts of it later; implemented behavior remains authoritative until that migration lands.

The root `AGENTS.md` remains authoritative for global repository safety, testing, architecture, storage, audit, and UI rules. Domain-specific behavior lives in the routed leaf files, not here.

This section describes the **disposable read cache**. It is not the whole
offline story any more: a growing set of content mutations is *local-first* and
runs through a separate durable store and sync coordinator (see
`offline-work-sync.md` and `docs/local-first-rollout-status.md`), never through
this cache.
Keep the two apart — durable user intent belongs in `local-store.js`, and a
pending or conflicted value must never be written into this cache.

**Which families are durable today** (create/edit/delete work with or without a
server, survive reload, and reconcile on acknowledgement):

- Work Tags: `ADD_WORK_TAG`, `REMOVE_WORK_TAG`
- the Tag vocabulary: `CREATE_TAG`, `SET_TAG_FIELD`, `DELETE_TAG`, `MERGE_TAG`
- Work creation (video / YouTube): `CREATE_WORK`
- Work deletion: `DELETE_WORK`
- Work opens: `MARK_WORK_OPENED`
- Work metadata: `SET_WORK_METADATA_FIELD`
- Work source identity: `SET_WORK_SOURCE`
- Work-Person roles: `ADD_WORK_PERSON_ROLE`, `REMOVE_WORK_PERSON_ROLE`,
  `SET_WORK_PERSON_ROLE_CREDIT`
- People: `CREATE_PERSON`, `SET_PERSON_METADATA_FIELD`, `DELETE_PERSON`
- Person Groups: `CREATE_PERSON_GROUP`, `SET_PERSON_GROUP_FIELD`,
  `ADD_PERSON_GROUP_MEMBER`, `REMOVE_PERSON_GROUP_MEMBER`,
  `DELETE_PERSON_GROUP`
- Folders: `CREATE_FOLDER`, `SET_FOLDER_FIELD`, `DELETE_FOLDER`,
  `SET_WORK_FOLDER`, `ADD_FOLDER_TAG`, `REMOVE_FOLDER_TAG`
- Playlists: `CREATE_PLAYLIST`, `SET_PLAYLIST_FIELD`,
  `REORDER_PLAYLIST_ITEMS`, `DELETE_PLAYLIST`, `SET_WORK_PLAYLIST`
- Concepts: `CREATE_CONCEPT`, `SET_CONCEPT_FIELD`, `SET_CONCEPT_IDENTITY`,
  `SET_CONCEPT_PARENTS`, `DELETE_CONCEPT`
- Positions: `CREATE_POSITION`, `SET_POSITION_FIELD`, `DELETE_POSITION`
- Arguments / Stances: `CREATE_ARGUMENT`, `SET_ARGUMENT_FIELD`,
  `SET_ARGUMENT_SOURCES`, `SET_ARGUMENT_TARGETS`, `DELETE_ARGUMENT`
- Notes: `CREATE_NOTE`, `SET_NOTE_FIELD`, `DELETE_NOTE`
- Research Projects: `CREATE_PROJECT`, `SET_PROJECT_FIELDS`, `DELETE_PROJECT`,
  `CREATE_PROJECT_QUESTION`, `SET_PROJECT_QUESTION_FIELDS`,
  `MOVE_PROJECT_QUESTION`, `DELETE_PROJECT_QUESTION`, `CREATE_PROJECT_LINK`,
  `SET_PROJECT_LINK_FIELDS`, `MOVE_PROJECT_LINK`, `DELETE_PROJECT_LINK`
- Work notes: `SET_WORK_RESEARCH_NOTE`, `SET_WORK_PRIVATE_NOTE`
- PDF annotations (already-available PDFs): `CREATE_PDF_ANNOTATION`,
  `SET_PDF_ANNOTATION`, `DELETE_PDF_ANNOTATION`
- Passages: `CREATE_PASSAGE`, `SET_PASSAGE_FIELDS`, `DELETE_PASSAGE`

`docs/local-first-rollout-status.md` is the running score and is authoritative
when this file and it disagree. Anything not listed there still calls a
canonical endpoint and is refused while PRKS is unreachable; do not assume a
surface is durable because a neighbouring one is.

The close of a keyed request (`POST /api/request-outcomes/{key}/close`) is the
one write that skips that refusal (`prksOfflineGuardMutation`). It answers a
request PRKS may already have committed, so it MUST be sent whenever it can
reach PRKS. A close that does not reach PRKS leaves the key open: the caller
keeps the request held until a close or a same-key resend is answered. Pinned
by `records.test.ts` "sends a create under its request key and closes that key
past the offline guard".

The read layer currently covers:

- Work detail pages and their managed PDFs
- the Concept index (`#/concepts`) and Concept detail (`#/concepts/:conceptId`)
- the Position index (`#/positions`) and Position detail (`#/positions/:positionId`)
- the Argument/Stance index (`#/arguments`, including `?kind=argument` and
  `?kind=stance`) and detail (`#/arguments/:argumentId`)
- the People index (`#/people`), its role views (`#/people/role/:role`) and
  Person detail (`#/people/:personId`)
- the Person Groups hierarchy (`#/people/groups`) and Group detail
  (`#/people/groups/:groupId`)
- the Playlist index (`#/playlists`) and Playlist detail
  (`#/playlists/:playlistId`)
- Research Graph (`#/graph`, including `?focus=<type>:<id>`)

The durable families above have an outbox, conflict resolution and
reconciliation; **this read cache must never grow one**. Durable user intent
belongs in `local-store.js` and the sync coordinator. There is still no CRDT or
character-level merging, no multi-user sync and no server push, and
PDF annotations on an already-available managed PDF are local-first
(metadata durable ops; PDF bytes stay in Cache Storage `prks-pdf-v3:<scope>:<epoch>`).
New PDF binary ingestion remains connection-required.

**ACK ordering goes through one core.** Every family merges an
acknowledgement into what the page holds through `prksSyncReconcile`
(`frontend-app/src/sync/reconcile.ts`, built to `frontend/js/sync-reconcile.js`).
An ACK replaces a held value only when that value is provably not newer: a
value with its own revision compares revisions; a value without one (a detail,
a row) is proven by its read watermark predating the operation's durable
queue sequence (`readOrder` on cache envelopes, `observe`/`carryObservation`
in memory). Never order by a clock.
Otherwise the cache drops the value and a live owner re-reads it
(`applyOwnerAck`). Pending overlays fold the queue with `overlay`. Never
hand-write another revision comparison in a family. Ported so far: Tag links
(Work and Folder), Work source, Work metadata, Work-Person roles, Work notes, Person fields, Folder fields, Folder Reminders, Work filing,
Person Group fields and memberships, PDF annotations. See *ACK ordering: one shared core* in
`docs/local-first-sync.md`.

**One cache writer.** Every write to the disposable cache commits through
one IndexedDB transaction in `offline-store.js` (`commit`). The checks and
the writes of one call run in that transaction, so two tabs never interleave
a check with a write.

- Each commit takes the next value of the shared cache clock
  (`cache_clock`). An envelope records the commit that wrote it (`version`).
- A write that is not a server GET answer also fences its key (`fence`). A
  deletion leaves a mark (`tombstone`) that holds the fence and is never
  served. A kind sweep and `clearAll` record their fence in the metadata
  store (`kind_fence:<kind>`, `cleared_fence`).
- A server GET takes `readMark()` before its request: the durable queue
  watermark and the cache clock. The store refuses the answer when a later
  fence covers its key (#1675) or the held read is provably later (#1658).
  Callers that cache a server answer outside `readThroughEntity` /
  `readThroughList` take `const mark = await prksOfflineReadMark()` before
  the request and pass it with the answer:
  `prksOfflineCacheServerEntity(kind, id, value, mark)`. Without a mark the
  answer cannot be ordered, and the store refuses it wherever a write fenced
  the key. A Work refresh after a mutation uses
  `fetchWorkDetails(id, { coherenceToken })`, which takes the mark itself.
- Only the runtime writes or deletes cached values. The page has no raw
  cache write or delete global: it reaches the cache through the reads, a
  server answer with its mark, `markEntityChanged` and the domain helpers
  after a mutation, and the ACK reconcilers
  (`tests/test_frontend_offline_store_owner.py`). The family modules write
  their edit-base pins with `prksOfflineCacheEditBase(kind, id, read)` and
  `prksOfflineCacheOrderBase(playlistId, read, since)`. The runtime merges a
  read with the cached pin by `prksSyncReconcile.editBaseAfterRead` and
  `orderBaseAfterRead`, so a pair an ACK moved meanwhile stays. The page has
  no generic merge write.
- The runtime decides whether a cached value may be served. A read with a
  `validate` check never serves a cached value that fails it, and drops that
  value. On the fallback path the read then answers `unavailable`; on the
  `preferCacheWhenOffline` path it goes on to the server. A 404 drops the
  cached copy of what the read asked for, unless that copy was read or
  written after the 404 arrived. A read that began earlier is not newer,
  even with a later start mark: it can reach the server first. Each drop
  runs in one cache unit and fences reads begun before it. A write that
  lands meanwhile makes the unit conflict; the drop then decides again on
  what the cache holds, so an older answer goes and a newer value stays.
  A newer copy the drop keeps gets a fence in the same cache unit, so no
  tab later writes an answer to a read begun before the 404 arrived.
  The 404 blocks the key in that tab at once: no peek or fallback serves it
  until the drop commits or keeps a newer copy, and no cache read begun
  before the 404 serves what it read. A later 404 or a later cleanup of
  the key takes it over; a cleanup that lost the key adds and lifts no
  block. Until the drop commits, the
  tab writes no server answer or patch to the
  key unless its read began after the 404 arrived. A drop that never
  commits keeps the key unservable in that tab until such a read replaces
  it; a drop that fails after such a read leaves the key servable. An ACK
  whose patch builds on a copy read before the 404 drops that copy in its
  own unit instead, so the operation can retire. That server answer fences its key in the cache up to its own start,
  so no tab later writes an answer to a read begun before it. Neither the
  404 nor a read waits on a stalled drop: past a short deadline the drop
  goes on behind it, and a 404's key stays unservable in that tab. A
  reader MUST NOT re-check the shape of a cached answer to delete it; it
  passes `validate` instead. Readers of one key MUST accept every shape the
  key holds (for example a merged Person's redirect), or the strictest
  reader drops the others' value.
- A refused server answer resolves false, as a failed write does. The
  runtime then keeps any local block on the key.
- A read sent after this page began dropping its entity
  (`markEntityChanged`) or sweeping its domain names every such deletion
  still pending in its mark (`afterSweeps`). Each deletion row and kind fence
  keeps a chain of its sweeps, with the clock of each one and the fence it
  replaced. The named sweeps at the newest end of the chain then do not
  refuse the answer; the fence before them, and any later one, still does.
  A fence that another write set between two named sweeps also still does.
  A named kind sweep leaves a deletion row for each entity it deletes, with
  that entity's own fence and chain. A read of one entity then answers only
  to writes of that entity, and a read that names a drop and the sweep is
  newer than both.
- `store.unit()` is the reconciliation unit. Its reads record the envelope
  they saw and see the unit's own writes; its writes are buffered.
  `commit()` writes them all in one transaction, and only if nothing the
  unit read changed meanwhile. Otherwise it answers `conflict` and writes
  nothing. A read that failed makes the unit fail. Never add a second write
  path to the cache.
- Each ACK handler runs in one unit (`runAckUnit`, #1681). The cache helpers
  an ACK reaches live in `cacheScope(store, afterCommit)` in
  `offline-runtime.js`; the runtime binds them to the page's store for reads
  and to a new unit for each ACK attempt. All writes of one ACK commit
  together. On `conflict` the handler runs again from fresh reads. A handler
  that answers false writes nothing, and its operation stays queued.
- In a unit a write resolves true at once and can still fail at commit. So
  an in-memory step that a write allows (clear an ineligible key, unblock a
  domain, refill a dropped Work) MUST go through `afterCommit`. An in-memory
  fence MUST be set before the write, never only when a write reports
  failure. A domain unblocks only once its sweep committed. When the unit
  does not commit, the server change still stands, so the sweep runs again
  on its own (`afterCommit(fn, otherwise)`).
- An in-memory fence that an attempt set stays until an attempt of the same
  ACK commits (`afterCommit(fn, otherwise, release)`). An ACK that gives up
  keeps its fences by `op_id`, and its replay lifts them when it commits,
  also after an attempt that threw. A release lifts only its own fence: a
  later block of the key takes it over.
- A superseded ACK keeps the newer state. A body cached from a read that
  began before that state was stored is dropped (`readClock` <
  state `version`, `dropBodyOlderThanState`). A patch keeps the read clock
  of the body it patched (`putEntity(..., basis)`): its other fields are
  that old.
- A handler MUST NOT call a function outside `cacheScope` that reaches the
  page's store, except through `afterCommit`
  (`test_ack_handlers_reach_the_cache_only_through_their_unit`).
- A superseded ACK MUST NOT leave two projections of one value at different
  server states: a projection older than the newer one held takes the newer
  value, or is dropped.
- A superseded ACK still owes the invalidation its change caused. It MUST
  sweep the domains that embed the value, or drop each copy older than the
  newer state, before it retires. A replay in another tab or after a reload
  knows nothing of earlier attempts.

A family becomes durable only by being *implemented* as one — a semantic
operation with validation, a revision or an explicit "no base revision" rule,
reconciliation and named refusals. See *Adding a family: the four shapes and
what each must declare* in `docs/local-first-sync.md` before starting one.

## Shared coherence-domain framework

Some cached read models span multiple canonical records, so per-entity
invalidation is not enough and must not be pretended to be. Those use an
explicit **offline coherence domain**: a named group of entity kinds and list
keys that are invalidated together.

The runtime's internal `markDomainChanged(domain, { entityKinds, listKeys })`
in `offline-runtime.js` owns this contract. Callers reach it only through one
named helper per domain. Each runtime instance defines it once (for example
`markConceptsChanged()`) with the domain's entity kinds and list keys. Code
inside the runtime calls the helper of its own instance. The page reaches the
production instance through the matching global (for example
`prksOfflineMarkConceptsChanged()`); there is no generic global. A new domain
adds its own helper and global. `markDomainChanged` increments the
domain's generation and blocks its cached fallback **synchronously**, then
sweeps the disposable cache (`deleteEntitiesByKind()` / `deleteList()`) in the
background. During that window no cached value in the domain may be served. The
domain unblocks only when the sweep **for that same generation** completed
successfully: a superseded generation's completion may never unblock, reset, or
publish eligibility for a newer one, and a failed sweep leaves the domain
conservatively blocked for the life of the runtime. The one exception is a
generation an ACK reconcile starts (`advanceDomainGeneration`): it only fences
reads in flight, and the reconcile patches or drops each row it touches
itself, so it adds nothing for a sweep to delete. A sweep still pending when it
starts carries its result to that generation; otherwise the domain would stay
blocked although every stale row is gone. Safe degradation is
"unavailable offline," never "known-stale shown offline"; online PRKS keeps
working normally either way. A read associated with a domain captures its
generation when the authoritative request begins and may publish a cache write
only while that generation is still current — an authoritative read never waits
for the sweep before rendering, and a skipped cache write is acceptable because
a later normal read repopulates it.

Domains are **independent**. Each is keyed by name in the runtime's
generation map, blocked set, and pending-invalidation map, so invalidating one
must never increment another's generation, block another's fallback, delete
another's disposable cache, or settle/unblock another's pending invalidation. A
domain whose cleanup failed degrades only itself: the others keep serving
offline, and PRKS keeps working online regardless.
