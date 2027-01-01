/* Contracts of the offline runtime (offline-runtime.js): the disposable
 * cache it reads and writes through offline-store.js, the shared ACK
 * ordering core (src/sync/reconcile.ts, built to sync-reconcile.js) and the
 * acknowledgements each family's sync handler accepts. Checked by
 * tsconfig.classic-sync.json. */

/** A JSON object from the server or the disposable cache. A field is
 * unknown until the code checks it, unless a named shape below states it. */
type PrksRecord = { [key: string]: unknown }

/** Marks a cache write as the answer of a server GET, taken before its
 * request: `start` is the durable queue watermark, `cacheStart` the shared
 * cache clock. Null when unknown. */
interface PrksServerRead {
  readonly start: PrksSyncOrder | null
  readonly cacheStart: number | null
  /** Deletions this page began before the request: their own fences do not refuse the answer. */
  readonly afterSweeps?: readonly string[]
  /** The order this page took the mark in. */
  readonly page?: number
  /** The answer replaces a 404: the cache refuses every later answer to a read begun up to `cacheStart`. */
  readonly fencesEarlier?: boolean
}

/** An entity snapshot as offline-store.js keeps it. */
interface PrksEntityEnvelope<T = PrksRecord> {
  readonly kind: string
  readonly id: string
  value: T
  readonly cachedAt: number
  readonly readOrder?: PrksSyncOrder | null
  readonly readStart?: PrksSyncOrder | null
  readonly readClock?: number | null
  readonly version?: number
  readonly fence?: number
}

/** The cached shape of each entity kind the runtime patches, as an
 * IndexedDB schema states it. A family's validator still rejects an older
 * stored shape before a patch. Every other kind is a plain record. */
interface PrksCacheEntities {
  'work-tag-options': PrksTagOptions
  'folder-tag-options': PrksTagOptions
  'work-metadata-state': PrksFieldRevisions
  'folder-state': PrksFieldRevisions
  'position-state': PrksFieldRevisions
  'work-passages': PrksRow[]
  'highlights': PrksHighlightList
  'argument-state': PrksArgumentState
  'concept-state': PrksConceptState
  'playlist-state': PrksPlaylistState
  'person-group-state': PrksPersonGroupState
  'work-folder-state': PrksWorkFolderState
  'work-playlist-state': PrksWorkPlaylistState
  'playlist-order-base': PrksPlaylistOrderBase
  'person-group-memberships': PrksPersonGroupMemberships
}

/** The first part of `GET /api/highlights` for one scope. */
interface PrksHighlightList {
  readonly total: number
  readonly highlights: readonly PrksRow[]
  readonly works: readonly PrksRow[]
}

/** The order a reorder was measured from, with its revision. */
interface PrksPlaylistOrderBase {
  playlist_id: string
  work_ids: string[]
  revision: number
}

type PrksCachedEntity<K extends string> = K extends keyof PrksCacheEntities ? PrksCacheEntities[K] : PrksRecord

/** A list snapshot as offline-store.js keeps it. */
interface PrksListEnvelope<T = unknown> {
  readonly listKey: string
  value: T
  readonly cachedAt: number
  readonly readOrder?: PrksSyncOrder | null
  readonly readStart?: PrksSyncOrder | null
  readonly readClock?: number | null
  readonly version?: number
  readonly fence?: number
}

/** The offline-store.js methods the runtime calls. Every write resolves
 * whether it committed. */
interface PrksOfflineStore {
  isAvailable(): Promise<boolean>
  getEntity<K extends string>(kind: K, id: string): Promise<PrksEntityEnvelope<PrksCachedEntity<K>> | null>
  /** `basis` is the cached envelope `value` was patched from; the write keeps its read clock. */
  putEntity(kind: string, id: string, value: unknown, sourceRevision: unknown, readOrder: PrksSyncOrder | null, serverRead?: PrksServerRead, basis?: { readonly readClock?: number | null } | null): Promise<boolean>
  /** Writes `merge(held)` in the transaction that read `held`; null writes nothing. */
  updateEntity?<K extends string>(
    kind: K,
    id: string,
    merge: (held: PrksCachedEntity<K> | null) => unknown,
    readOrder: PrksSyncOrder | null | undefined,
  ): Promise<unknown>
  deleteEntity?(kind: string, id: string, sweep?: string): Promise<boolean>
  /** Null when the read failed. */
  getEntitiesByKind?<K extends string>(kind: K): Promise<PrksEntityEnvelope<PrksCachedEntity<K>>[] | null>
  deleteEntitiesByKind(kind: string, sweep?: string, since?: number | null, keep?: readonly string[]): Promise<boolean>
  getList<T = unknown>(listKey: string): Promise<PrksListEnvelope<T> | null>
  putList?(listKey: string, value: unknown, sourceRevision: unknown, readOrder: PrksSyncOrder | null, serverRead?: PrksServerRead, basis?: { readonly readClock?: number | null } | null): Promise<boolean>
  deleteList?(listKey: string, sweep?: string, since?: number | null): Promise<boolean>
  clearAll(): Promise<boolean>
  stats(): Promise<{ available: boolean; entityCount: number; listCount: number; approxBytes: number }>
  /** The shared cache clock; null when the cache cannot be read. */
  readClock?(): Promise<number | null>
  /** A reconciliation unit: see PrksCacheUnit. */
  unit?(): PrksCacheUnit
}

/** How a unit's commit ended. `conflict`: an entry the unit read changed,
 * nothing was written. `newer`: the cache belongs to a newer Library epoch. */
type PrksCacheUnitOutcome = 'committed' | 'conflict' | 'newer' | 'failed'

/** One atomic reconciliation over the shared cache (offline-store.js
 * `unit`). Reads record what they saw and see the unit's own writes; writes
 * are buffered and resolve true at once. `commit` writes them all in one
 * transaction, only if nothing the unit read changed meanwhile. A failed
 * read makes the unit fail. */
interface PrksCacheUnit {
  isAvailable(): Promise<boolean>
  getEntity<K extends string>(kind: K, id: string): Promise<PrksEntityEnvelope<PrksCachedEntity<K>> | null>
  getEntitiesByKind<K extends string>(kind: K): Promise<PrksEntityEnvelope<PrksCachedEntity<K>>[] | null>
  getList<T = unknown>(listKey: string): Promise<PrksListEnvelope<T> | null>
  putEntity(kind: string, id: string, value: unknown, sourceRevision: unknown, readOrder: PrksSyncOrder | null, serverRead?: PrksServerRead | null, basis?: { readonly readClock?: number | null } | null): Promise<boolean>
  updateEntity<K extends string>(
    kind: K,
    id: string,
    merge: (held: PrksCachedEntity<K> | null) => unknown,
    readOrder: PrksSyncOrder | null | undefined,
  ): Promise<unknown>
  deleteEntity(kind: string, id: string, sweep?: string): Promise<boolean>
  deleteEntitiesByKind(kind: string, sweep?: string, since?: number | null, keep?: readonly string[]): Promise<boolean>
  putList(listKey: string, value: unknown, sourceRevision: unknown, readOrder: PrksSyncOrder | null, serverRead?: PrksServerRead | null, basis?: { readonly readClock?: number | null } | null): Promise<boolean>
  deleteList(listKey: string, sweep?: string, since?: number | null): Promise<boolean>
  /** Refuses later answers to reads begun before cache clock `upTo`; the value stays. */
  fenceEntity(kind: string, id: string, upTo: number): Promise<boolean>
  fenceList(listKey: string, upTo: number): Promise<boolean>
  /** Runs `fn` after the commit, never when it does not commit. */
  afterCommit(fn: () => void): void
  commit(): Promise<PrksCacheUnitOutcome>
}

/** `prksSyncReconcile`: the built src/sync/reconcile-entry.ts. The entry is
 * in the strict project's files, so this type is the module's own. */
type PrksSyncReconcileCore = typeof import('./src/sync/reconcile-entry')

/** A read through the cache: never a cached value with server provenance. */
interface PrksOfflineRead<T = unknown> {
  value: T | null
  source: 'server' | 'cache' | 'unavailable'
  cachedAt: number | null
}

interface PrksOfflineReadOptions {
  domain?: string
  signal?: AbortSignal | null
  /** Accepts the server's body before it is cached or returned. */
  validate?: (value: unknown) => unknown
  preferCacheWhenOffline?: boolean
  /** Passed unchanged to the request coordinator. */
  requestPolicy?: PrksRequestPolicy
}

interface PrksRequestPolicy {
  priority?: 'foreground' | 'background'
  dedupe?: boolean
  retry?: boolean
  reportReachability?: boolean
  /** Ends the download of a mutation's answer, not the wait for the answer. */
  bodySignal?: AbortSignal
  /** Handed to a caller that joins this request (prksSharedResponseStart). */
  startEvidence?: PrksServerRead
}

/** A domain sweep: the entity kinds and list keys it drops together. */
interface PrksDomainSpec {
  entityKinds?: readonly string[]
  listKeys?: readonly string[]
  /** The cache clock a sweep keeps server reads begun after; null keeps none. */
  since?: number | null
  /** Ids of entities the same unit proved: the sweep leaves them. */
  keepEntities?: readonly string[]
}

/** A Work merge `{work_id, target_work_id}` or a Person merge
 * `{person_id, target_person_id}`; an attempt also names its id and start. */
interface PrksMergeRepair {
  work_id?: string
  target_work_id?: string
  person_id?: string
  target_person_id?: string
  attempt?: boolean
  attempt_id?: string
  at?: number
}

/** A merge attempt this page knows is open. */
interface PrksMergeAttempt extends PrksMergeRepair {
  attempt: true
  attempt_id: string
  at: number
}

interface PrksMergeChannel {
  post(pair: PrksMergeRepair): void
  subscribe(fn: (pair: PrksMergeRepair | undefined) => void): void
}

/** The durable merge records local-store.js keeps (sync-runtime.js `prksMergeRepairs`). */
interface PrksMergeRepairStore {
  record(repair: PrksMergeRepair): unknown
  list(): unknown
  clear(repair: PrksMergeRepair): unknown
}

/** A cached revision projection with one entry per field. */
interface PrksFieldRevisions {
  fields: Record<string, { revision: number; value?: string } | undefined>
  [key: string]: unknown
}

/** A row of a cached catalogue or an embedded summary. */
interface PrksRow {
  id?: unknown
  [key: string]: unknown
}

/** The two cached Research Graph snapshots. */
interface PrksGraphNode extends PrksRow {
  type?: unknown
  record_id?: unknown
  label?: unknown
}
interface PrksGraphEdge {
  id: string
  type: string
  source: string
  target: string
}

/* ---- Acknowledgements ------------------------------------------------
 * Each is the ACKNOWLEDGED answer the family handler's `isResult` accepts
 * before the sync runtime calls the reconciler. */

interface PrksAckBase {
  readonly code?: unknown
  readonly changed?: unknown
  readonly server_revision?: unknown
  readonly [key: string]: unknown
}

/** A Group membership ACK; `person_id` is the operation's own (memberHandler.isResult). */
interface PrksPersonGroupMemberAck extends PrksAckBase {
  readonly group_id: string
  readonly person_id: string
  readonly present: boolean
  readonly changed: boolean
  readonly server_revision: number
  readonly group_name?: string
  readonly group_name_revision?: number
}

interface PrksTagLinkAck extends PrksAckBase {
  readonly tag_id: string
  readonly present: boolean
  readonly server_revision: number
  readonly tag: { readonly id: string; readonly name: string; readonly color: string | null }
}
interface PrksWorkTagAck extends PrksTagLinkAck { readonly work_id: string }
interface PrksFolderTagAck extends PrksTagLinkAck { readonly folder_id: string }

interface PrksWorkFieldAck extends PrksAckBase {
  readonly work_id: string
  readonly field: string
  /** Absent for a byte-limited field (`value_omitted`). */
  readonly value?: string
  readonly server_revision: number
}

interface PrksWorkRoleAck extends PrksAckBase {
  readonly work_id: string
  readonly person_id: string
  readonly role_type: string
  readonly present: boolean
  readonly credit_name: string
  readonly canonical_name?: unknown
  readonly first_name?: unknown
  readonly last_name?: unknown
  /** The place among the links of the Work, for a present link. */
  readonly order_index?: number
}

interface PrksPdfAnnotationAck extends PrksAckBase {
  readonly work_id: string
  readonly annotation_id: string
  readonly present?: unknown
  readonly annotation?: unknown
  readonly canonical_annotation_set_revision?: unknown
}

interface PrksWorkSourceAck extends PrksAckBase {
  readonly work_id: string
  readonly source: Readonly<Record<string, unknown>>
}

interface PrksWorkNoteAck extends PrksAckBase {
  readonly work_id: string
  readonly research_refs?: unknown
}

interface PrksRecentOpenAck extends PrksAckBase {
  readonly work_id: string
  readonly recent_item?: unknown
}

interface PrksPersonAck extends PrksAckBase {
  readonly person_id: string
  readonly person?: PrksRow
  readonly field?: unknown
  readonly field_revisions?: unknown
}

interface PrksFolderAck extends PrksAckBase {
  readonly folder_id: string
  readonly folder?: PrksRow
  readonly field?: unknown
  readonly member_work_ids?: unknown
}

interface PrksWorkFolderAck extends PrksAckBase {
  readonly work_id: string
  readonly folder_id?: unknown
  readonly folder_title?: unknown
}

interface PrksPositionAck extends PrksAckBase {
  readonly position_id: string
  readonly position?: PrksRow
  readonly field?: unknown
}

interface PrksNoteAck extends PrksAckBase {
  readonly note_id: string
  readonly field?: unknown
}

interface PrksPassageAck extends PrksAckBase {
  readonly passage_id: string
  readonly passage?: PrksRow
}

interface PrksArgumentAck extends PrksAckBase {
  readonly argument_id: string
  readonly field?: unknown
}

interface PrksConceptAck extends PrksAckBase {
  readonly concept_id: string
  readonly concept?: PrksRow
  readonly field?: unknown
  readonly name?: unknown
  readonly aliases?: unknown
  readonly parent_ids?: unknown
}

interface PrksPlaylistAck extends PrksAckBase {
  readonly playlist_id: string
  readonly playlist?: PrksRow
  readonly field?: unknown
  readonly work_ids?: unknown
}

interface PrksWorkPlaylistAck extends PrksAckBase {
  readonly work_id: string
  readonly playlist_id?: unknown
  readonly playlist_title?: unknown
}

interface PrksTagAck extends PrksAckBase {
  readonly tag_id: string
  readonly field?: unknown
  readonly tag?: PrksRow
  readonly canonical_tag_id?: unknown
  readonly affected_work_ids?: unknown
  readonly affected_folder_ids?: unknown
  readonly affected_tag_options_work_ids?: unknown
  readonly affected_tag_options_folder_ids?: unknown
}

interface PrksWorkAck extends PrksAckBase {
  readonly work_id: string
  readonly playlist_id?: unknown
  readonly role_count?: unknown
}

interface PrksPersonGroupAck extends PrksAckBase {
  readonly group_id: string
  readonly group?: PrksRow
  readonly field?: unknown
  readonly person_id?: unknown
  readonly present?: unknown
  readonly group_name?: unknown
  readonly group_name_revision?: unknown
}

/* ---- Cached shapes the reconcilers patch ---------------------------- */

/** `work-tag-options` / `folder-tag-options`: link revisions per Tag. */
interface PrksTagOptions {
  assigned: { tag_id: string; relation_revision: number }[]
  known_absent: Record<string, number>
  [key: string]: unknown
}

/** An entity kind whose records embed Work summaries (`rows` reads them). */
interface PrksSummarySpec {
  readonly kind: string
  readonly domain: string
  rows(value: PrksRecord): unknown
}

/** The name of a `<kind>-state` validator another script defines. */
type PrksStateShapeName =
  | 'prksIsFolderStateShape'
  | 'prksIsPositionStateShape'
  | 'prksIsConceptStateShape'
  | 'prksIsPlaylistStateShape'
  | 'prksIsPersonGroupStateShape'

/** `argument-state`: field revisions plus the two list revisions. */
interface PrksArgumentState extends PrksFieldRevisions {
  sources?: { revision: number }
  targets?: { revision: number }
}

interface PrksOfflineRuntimeDeps {
  now?: () => number
  prksRequest?: ((url: string, init?: RequestInit, policy?: PrksRequestPolicy) => Promise<Response>) | null
  store?: PrksOfflineStore | null
  window?: Pick<Window, 'addEventListener'> | null
  setTimeout?: (fn: () => void, ms: number) => number
  clearTimeout?: (id: number) => void
  caches?: Pick<CacheStorage, 'open' | 'delete'> | null
  navigator?: { storage?: { estimate?: () => Promise<{ usage?: number }> } } | null
  scope?: PrksAckRelayScope | null
  syncOrder?: Pick<PrksPageLocalStore, 'readWatermark' | 'operationOrder'> | null
  mergeRepairs?: PrksMergeRepairStore | null
  mergeChannel?: PrksMergeChannel | null
}

interface PrksConceptState extends PrksFieldRevisions {
  identity_revision?: number
  parents_revision?: number
}
interface PrksPlaylistState extends PrksFieldRevisions {
  order_revision?: number
}
/** One Person Group membership, as either membership projection records it. */
interface PrksMembershipPair {
  revision: number
  present?: boolean
}
interface PrksPersonGroupState extends PrksFieldRevisions {
  members?: { person_id: string; revision: number; present: boolean }[]
}
interface PrksPersonGroupMemberships {
  groups?: { group_id: string; revision: number; present: boolean }[]
  [key: string]: unknown
}
interface PrksWorkFolderState {
  revision: number
  [key: string]: unknown
}
interface PrksWorkPlaylistState {
  revision: number
  [key: string]: unknown
}

/** One Work reference column a cached record of another kind carries
 * (work-metadata-state.js `prksWorkReferencePatches`). */
interface PrksWorkReferencePatch {
  readonly path: string
  readonly key: string
  readonly accepts: ((item: PrksRow) => boolean) | null
  readonly column: string
  readonly value: unknown
}

/** An ACK whose handler checked `server_revision` as a non-negative integer. */
type PrksRevisioned<T> = T & { readonly server_revision: number }
