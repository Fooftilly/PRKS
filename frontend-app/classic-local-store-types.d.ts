/* Contracts of the durable queue owner (local-store.js): its IndexedDB
 * stores, the transaction helpers, and the input each family writer accepts.
 * Callers are not checked, so each writer still validates its input.
 * Checked by tsconfig.classic-sync.json. */

/** A row of the `operations` store. local-store.js is its only writer. */
type PrksStoredOperation = { -readonly [K in keyof PrksSyncOperation]: PrksSyncOperation[K] }

/** A row of the `restored` store: an operation that left the queue, because the
 * Library has a newer epoch or because the account became a Reader. */
interface PrksRestoredOperation extends PrksStoredOperation {
  restored_at?: string
  superseded_by_epoch?: string
  held_for?: string
  held_at?: string
}

/** A row of the `metadata` store. A retired field ACK keeps its op id and
 * revision beside the key; every other row keeps a `value`. */
interface PrksMetadataRow {
  key: string
  value?: unknown
  created_at?: string
  op_id?: unknown
  server_revision?: unknown
}

/** The value each object store holds, as an IndexedDB schema states it. */
interface PrksLocalStores {
  operations: PrksStoredOperation
  metadata: PrksMetadataRow
  restored: PrksRestoredOperation
}

/** The object store methods local-store.js calls. */
interface PrksObjectStore<T> {
  get(key: IDBValidKey): IDBRequest<T | undefined>
  getAll(): IDBRequest<T[]>
  put(value: T): IDBRequest<IDBValidKey>
  delete(key: IDBValidKey): IDBRequest<undefined>
}

/** One request in the transaction `runTransaction` opened. */
interface PrksStoreRequest {
  <K extends keyof PrksLocalStores, R>(
    storeName: K,
    run: (store: PrksObjectStore<PrksLocalStores[K]>) => IDBRequest<R>,
  ): Promise<R>
}

/** Kept in the local context of an undo, for when it is answered. */
interface PrksUndoContext {
  readonly undo: true
  /** The files around a file that goes back to a Playlist, itself included. */
  readonly order?: readonly string[]
}

/** How `asUndo` writes. */
interface PrksUndoWrite {
  /** Whether the queue still is what the undo was measured against. */
  readonly holds: (operations: readonly PrksStoredOperation[]) => boolean
  readonly order?: readonly string[]
  /** A change of the user comes back that the server never had, so a refusal of it is a conflict. */
  readonly ordinary?: boolean
}

/** A request that names the Library epoch of the rows it writes. */
interface PrksEpochRequest extends PrksStoreRequest {
  /** The change takes back an earlier one (`asUndo`). */
  readonly undo?: PrksUndoContext | null
  libraryEpoch: string
}

/** A request inside `runIntent`: its epoch is the page's. */
interface PrksIntentRequest extends PrksEpochRequest {
  /** The intent changed the conflict set; other tabs learn of it after commit. */
  conflictsChanged(): void
}

/** What the server stores for one Argument source row. */
interface PrksArgumentSourceRow {
  /** The Passage of that Work the citation quotes. */
  passage_id?: string
  work_id: string
  pages: string
}

/** What the server stores for one Argument target row. */
interface PrksArgumentTargetRow {
  type: string
  id: string
  verdict_id: string
}

/** research-links.js: the server's Concept name and key rules. */
interface PrksConceptNameRules {
  name(text: string): string
  key(text: string): string
}

/** A Concept name and alias set as the server stores them. */
interface PrksConceptIdentity {
  name: string
  aliases: string[]
}

/** A server text rule (`FIELD_LIMITS`). */
interface PrksFieldRule {
  readonly max: number
  readonly unit: 'bytes' | 'chars'
  readonly read: 'strip' | 'words' | 'nfc-words' | 'raw'
  readonly required: boolean
  readonly plain: boolean
}

/** What the store supplies to `prksNormalizeOperationEnvelope`. */
interface PrksEnvelopeContext {
  opId?: unknown
  deviceId: string
  createdAt: string
  sequence: number
  libraryEpoch: string
}

/** Options of `createPrksLocalStore`. Self-tests name their own database and clock. */
interface PrksLocalStoreOptions {
  indexedDB?: IDBFactory | null
  now?: () => number
  uuid?: () => string
  dbName?: string
  dbVersion?: number
  scope?: Pick<PrksBrowserScope, 'dbName'> & Partial<Pick<PrksBrowserScope, 'pageEpoch' | 'readOnly' | 'subscribe'>>
  libraryEpoch?: () => string | null
}

/** The intent a family writer hands to `insertEnvelopeIn`. */
interface PrksOperationEnvelope {
  operation: string
  entity_type: string
  entity_id: string
  payload?: Readonly<Record<string, unknown>>
  base_revision?: number | null
  depends_on?: readonly string[]
  occurred_at?: string
}

/** What a field editor showed: the value, its revision, and the unsent edit it pinned. */
interface PrksObservedField {
  readonly value: string
  readonly revision: number
  readonly pending?: string | null
  readonly pendingOp?: string | null
}

/** The last retired ACK of one field. */
interface PrksRetiredFieldAck {
  readonly op_id: string
  readonly server_revision: number
}

/** False once the edit session that started a write has ended. */
type PrksStillOwns = () => boolean

/** "This Tag is now attached / detached" within one Work's or Folder's scope. */
interface PrksTagRelationshipIntent {
  entityType: 'work' | 'folder'
  entityId: string
  tagId: string
  present: boolean
  baseState: boolean
  baseRevision: number
  tag: unknown
  dependsOn: readonly string[]
}

/** One Work-Person link in one role: `state` is null (absent) or the credit name. */
interface PrksWorkRoleLink {
  /** The place among the links of the Work that an Undo gives back. */
  readonly order_index?: number
  readonly person_id: string
  readonly role_type: string
  readonly state: string | null
}

/** The PDF annotation a save wants to exist. */
interface PrksPdfAnnotationDesired {
  readonly annotation_id: string
  readonly annotation: Readonly<Record<string, unknown>>
}

/** The acknowledged PDF annotation a save is measured against. */
interface PrksPdfAnnotationObserved {
  readonly present: boolean
  readonly revision: number
  readonly annotation_id?: unknown
  /** The PDF that the user annotated. */
  readonly asset_id?: unknown
  readonly annotation?: unknown
  /** The operation whose ACK gave `revision`. */
  readonly acknowledged_op_id?: unknown
}

/** What an Argument editor read of the unsent row it replaces (`payload` as JSON). */
interface PrksExpectedRow {
  readonly op_id: string
  readonly payload: string
  readonly base_revision: number | null
}

/** A Work source as the source editor parsed it. */
interface PrksWorkSourceInput {
  readonly kind: string
  readonly url: string
  readonly identity: string
}

interface PrksWorkSourceObserved {
  readonly identity: string
  readonly revision: number
}

interface PrksOperationFilter {
  readonly status?: unknown
}

interface PrksLocalStoreStats {
  total: number
  pendingTotal: number
  byStatus: Record<string, number>
  approxBytes: number
}
