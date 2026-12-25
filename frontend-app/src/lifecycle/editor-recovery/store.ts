/**
 * IndexedDB store for editor recovery drafts (`prks-editor-recovery-v1`).
 *
 * Two object stores written together: `drafts` (small metadata, enumerated
 * with getAll + filter) and `bodies` (`{draftId, generation, body}`). Every
 * write puts both in one readwrite transaction and resolves only from
 * `oncomplete`; an abort rejects, so metadata and body never diverge and a
 * write is never reported before it committed.
 *
 * Write transactions request `{durability: 'relaxed'}` where supported and fall
 * back to a plain readwrite transaction. That covers reload, tab close and a
 * browser-process crash. It is not a promise against OS crash or power loss;
 * the semantic operation queue stays the strict durability boundary.
 *
 * Every decision that depends on stored state (owner, generation, exact body)
 * is made inside the same transaction that writes or deletes, so concurrent
 * pages are serialized by IndexedDB itself. Nothing here deletes by age.
 */

import type { IDBPDatabase, IDBPTransaction, wrap } from 'idb'
import { sameBody, type Fingerprinter } from './fingerprint'
import {
  BODIES_STORE,
  DRAFTS_STORE,
  RECORD_VERSION,
  RECOVERY_DB_VERSION,
  UNKNOWN_BASE,
  entityKeyOf,
  isSupportedRecord,
  type DraftBase,
  type DraftBodyRow,
  type DraftEntityType,
  type DraftKind,
  type DraftOwner,
  type DraftPipeline,
  type DraftRecord,
  type EmergencyEntry,
  type EmergencyPayload,
} from './schema'

/** `retired`: the browser scope this store belongs to was signed out or replaced (#629). */
export type RecoveryStoreErrorCode = 'unavailable' | 'blocked' | 'quota' | 'aborted' | 'retired'

export class RecoveryStoreError extends Error {
  readonly code: RecoveryStoreErrorCode
  constructor(code: RecoveryStoreErrorCode, message: string) {
    super(message)
    this.name = 'RecoveryStoreError'
    this.code = code
  }
}

export type DurabilityMode = 'relaxed' | 'default'

export interface RecoveryStoreOptions {
  indexedDB?: IDBFactory | null
  /** The scope's database (`RecoveryNames.dbName`). Required: there is no unscoped database. */
  name: string
  /**
   * 'auto' requests relaxed durability when `IDBTransaction.prototype` exposes
   * `durability`. Tests force 'relaxed' (try the option even without the
   * prototype hint) or 'none' (never pass it).
   */
  durability?: 'auto' | 'relaxed' | 'none'
  now?: () => number
  /** Optional precheck before exact body comparison (tests inject colliding ones). */
  fingerprint?: Fingerprinter
  /** Defaults to the page's `window.idb`. */
  idb?: IdbApi
}

export interface CreateLineage {
  kind: DraftKind
  entityType: DraftEntityType
  entityId: string
  owner: DraftOwner
  base: DraftBase
}

export interface WriteGenerationInput {
  draftId: string
  /** The writing page. Only the owner page may write an existing lineage. */
  pageInstanceId: string
  generation: number
  body: string
  paneId?: string
  base?: DraftBase
  /** Replaces the stored pipeline when given (null clears it). */
  pipeline?: DraftPipeline | null
  /** Create the lineage if it does not exist yet. */
  create?: CreateLineage
}

/**
 * Metadata-only update of a lineage this page owns: the base its body was
 * typed against and its relationship to the save pipeline. Never touches the
 * body or the generation.
 */
export interface UpdateLineageInput {
  draftId: string
  pageInstanceId: string
  base?: DraftBase
  pipeline?: DraftPipeline | null
}

/** `ok` committed; every other outcome wrote nothing. */
export type WriteOutcome = 'ok' | 'not-owner' | 'missing' | 'stale' | 'unsupported'
export type AdoptOutcome =
  | { outcome: 'ok'; record: DraftRecord }
  | { outcome: 'conflict' | 'missing' | 'unsupported' }
export type DeleteOutcome = 'deleted' | 'kept' | 'missing' | 'unsupported'
export type EmergencyOutcome = 'written' | 'tail-missing' | 'created' | 'forked' | 'noop' | 'dropped' | 'suppressed' | 'deferred'

/** What a discard tombstone records: enough to name the lineage, never its text. */
export interface DiscardTombstone {
  kind: DraftKind
  entityType: DraftEntityType
  entityId: string
  generation: number
  /** The discarding page, whose stale emergency key the tombstone answers. */
  pageInstanceId: string
}

/**
 * A discard chosen from a review of one exact record: `kept` unless the
 * stored record still has this owner page, generation and status, so an
 * action decided on stale information never removes newer text.
 */
export interface DiscardExpectation {
  pageInstanceId: string
  generation: number
  status: DraftRecord['status']
}

export interface RecoveryStore {
  writeGeneration(input: WriteGenerationInput): Promise<WriteOutcome>
  /** Owner-checked metadata update in one transaction; `missing` for an absent or discarded record. */
  updateLineage(input: UpdateLineageInput): Promise<WriteOutcome>
  /**
   * Compare-and-set ownership: succeeds only if the stored owner page is still
   * `expectedPageInstanceId` and, when given, the stored generation is still
   * `expectedGeneration` (the body the caller read is the newest).
   */
  adopt(draftId: string, expectedPageInstanceId: string, owner: DraftOwner, expectedGeneration?: number): Promise<AdoptOutcome>
  get(draftId: string): Promise<DraftRecord | null>
  getBody(draftId: string): Promise<DraftBodyRow | null>
  listByEntity(kind: DraftKind, entityId: string): Promise<DraftRecord[]>
  listAll(): Promise<DraftRecord[]>
  /**
   * Deletes only if the stored generation is `generation` and the stored body
   * is exactly `body`; with `expectedPageInstanceId`, also only while that
   * page still owns the lineage (not adopted since it was read).
   */
  deleteIfAcknowledged(draftId: string, generation: number, body: string, expectedPageInstanceId?: string): Promise<DeleteOutcome>
  /** Deletes only if the stored body is exactly `body` (proven equal to acknowledged state). */
  deleteIfEqual(draftId: string, body: string): Promise<DeleteOutcome>
  /**
   * Explicit user discard. With `tombstone`, the body is deleted and a
   * bodyless `discarded` record stays in its place, so an emergency entry
   * that could not be cleared can never recreate the draft. `clearTombstone`
   * removes it later. Every delete (discard or acknowledgement) of a record
   * with an `emergencySource` leaves such a tombstone for that page.
   */
  discard(draftId: string, tombstone?: DiscardTombstone, expected?: DiscardExpectation): Promise<DeleteOutcome>
  /**
   * Called once that page's emergency key is gone: drops what answered that
   * key. A tombstone answering only that page is deleted; one also answering
   * another page's key (its `emergencySource`) stays for that one; a live
   * record loses its `emergencySource` mark. Anything else is kept.
   */
  clearTombstone(draftId: string, pageInstanceId: string): Promise<DeleteOutcome>
  /**
   * Leaves a `discarded` tombstone for a lineage only an emergency key holds,
   * so no merge ever creates it (#533). `kept` when any record of that id
   * exists by then: a lineage someone wrote meanwhile is never replaced.
   */
  tombstoneIfAbsent(draftId: string, tombstone: DiscardTombstone): Promise<'suppressed' | 'kept'>
  /** Applies one emergency entry from a page that is no longer alive (§6 merge rules). */
  applyEmergencyEntry(payload: EmergencyPayload, entry: EmergencyEntry): Promise<EmergencyOutcome>
  /** Durability mode the most recent write transaction actually used. */
  lastDurability(): DurabilityMode | null
  close(): void
  /**
   * The browser scope was signed out or replaced (#629): closes the database
   * and refuses every later operation, including one whose open is still in
   * flight. Nothing stored is removed; the account reads it after signing in.
   */
  retire(): void
  /**
   * Every store of the browser scope was removed on purpose: retires, then
   * deletes this database, which a write that landed after the removal made again.
   */
  remove(): void
  isRetired(): boolean
}

function supportsDurabilityHint(): boolean {
  try {
    return typeof IDBTransaction !== 'undefined' && 'durability' in IDBTransaction.prototype
  } catch {
    return false
  }
}

type Tx<M extends IDBTransactionMode = IDBTransactionMode> = IDBPTransaction<unknown, string[], M>
type WriteTx = Tx<'readwrite'>

/** The vendored `idb` (`frontend/vendor/idb/idb.min.js`); only `wrap` is used. */
export interface IdbApi {
  wrap: typeof wrap
}

/** A request can fail with the quota error before the transaction records one. */
function errorFromTransaction(tx: Tx, cause?: unknown): RecoveryStoreError {
  const names = [tx.error?.name, (cause as { name?: unknown } | null | undefined)?.name]
  if (names.includes('QuotaExceededError')) return new RecoveryStoreError('quota', 'Recovery storage is full.')
  return new RecoveryStoreError('aborted', 'The recovery write was rolled back.')
}

function clonePipeline(pipeline: DraftPipeline | null): DraftPipeline | null {
  if (!pipeline) return null
  return {
    ...pipeline,
    blockedBase: pipeline.blockedBase ? { ...pipeline.blockedBase } : null,
    ownQueued: pipeline.ownQueued ? { ...pipeline.ownQueued, base: { ...pipeline.ownQueued.base } } : null,
    ...(pipeline.saving !== undefined ? { saving: pipeline.saving ? { ...pipeline.saving } : null } : {}),
  }
}

/** Lineage id for an emergency tail forked away from a lineage adopted since. Deterministic, so merges are idempotent. */
export function forkedDraftId(draftId: string, generation: number): string {
  return draftId + '.e' + generation
}

export interface RecoveryDatabaseProbeOptions {
  indexedDB?: IDBFactory | null
  /** The scope's database (`RecoveryNames.dbName`). */
  name: string
}

/** Reading indexedDB throws SecurityError where the browser denies storage; that is no factory. */
function defaultIndexedDB(): IDBFactory | null {
  try {
    return globalThis.indexedDB ?? null
  } catch {
    return null
  }
}

/**
 * Whether the recovery database `name` exists, read only from the browser's
 * database list: `null` (unknown) without a factory, where the browser cannot
 * list databases, or when the listing fails. It never opens, creates or
 * upgrades a database, so a reader can ask without building the runtime.
 */
export async function recoveryDatabaseExists(options: RecoveryDatabaseProbeOptions): Promise<boolean | null> {
  const factory = options.indexedDB === undefined ? defaultIndexedDB() : options.indexedDB
  if (!factory || typeof factory.databases !== 'function') return null
  try {
    const listed = await factory.databases()
    return listed.some((db) => !!db && db.name === options.name)
  } catch {
    return null
  }
}

export function createRecoveryStore(options: RecoveryStoreOptions): RecoveryStore {
  const factory = options.indexedDB === undefined ? defaultIndexedDB() : options.indexedDB
  const name = options.name
  if (!name) throw new Error('recovery storage needs a signed-in scope')
  const now = options.now || Date.now
  const durability = options.durability || 'auto'
  const compare = { fingerprint: options.fingerprint }
  const idb = options.idb ?? globalThis.window?.idb ?? null
  let dbPromise: Promise<IDBPDatabase> | null = null
  let handle: IDBDatabase | null = null
  let lastMode: DurabilityMode | null = null
  let retired = false

  function retiredError(): RecoveryStoreError {
    return new RecoveryStoreError('retired', 'This account is signed out of recovery storage.')
  }

  function openDb(): Promise<IDBPDatabase> {
    if (retired) return Promise.reject(retiredError())
    if (dbPromise) return dbPromise
    const opening = new Promise<IDBPDatabase>((resolve, reject) => {
      if (!factory || !idb) {
        reject(new RecoveryStoreError('unavailable', 'IndexedDB is not available.'))
        return
      }
      let req: IDBOpenDBRequest
      try {
        req = factory.open(name, RECOVERY_DB_VERSION)
      } catch {
        reject(new RecoveryStoreError('unavailable', 'Could not open recovery storage.'))
        return
      }
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(DRAFTS_STORE)) db.createObjectStore(DRAFTS_STORE, { keyPath: 'draftId' })
        if (!db.objectStoreNames.contains(BODIES_STORE)) db.createObjectStore(BODIES_STORE, { keyPath: 'draftId' })
      }
      req.onsuccess = () => {
        const db = req.result
        // Retired while the open was in flight: never handed out.
        if (retired) {
          try {
            db.close()
          } catch {
            /* ignore */
          }
          reject(retiredError())
          return
        }
        handle = db
        db.onversionchange = () => {
          try {
            db.close()
          } catch {
            /* ignore */
          }
          if (handle === db) handle = null
          dbPromise = null
        }
        resolve(idb.wrap(db))
      }
      req.onerror = () => reject(new RecoveryStoreError('unavailable', 'Could not open recovery storage.'))
      req.onblocked = () => reject(new RecoveryStoreError('blocked', 'Recovery storage is blocked by another tab.'))
    })
    dbPromise = opening
    // A failed open is not cached: the next write retries.
    opening.catch(() => {
      if (dbPromise === opening) dbPromise = null
    })
    return opening
  }

  function begin<M extends IDBTransactionMode>(db: IDBPDatabase, mode: M): Tx<M> {
    const stores = [DRAFTS_STORE, BODIES_STORE]
    if (mode === 'readwrite' && (durability === 'relaxed' || (durability === 'auto' && supportsDurabilityHint()))) {
      try {
        const tx = db.transaction(stores, mode, { durability: 'relaxed' })
        lastMode = 'relaxed'
        return tx
      } catch {
        /* the options argument is not supported: fall through to a plain transaction */
      }
    }
    const tx = db.transaction(stores, mode)
    if (mode === 'readwrite') lastMode = 'default'
    return tx
  }

  /**
   * Runs `fn` in one transaction over both stores and resolves with its value
   * only after the transaction committed. `fn` awaits only this transaction's
   * requests, or IndexedDB commits early.
   */
  async function run<T, M extends IDBTransactionMode>(mode: M, fn: (tx: Tx<M>) => Promise<T>): Promise<T> {
    const db = await openDb()
    if (retired) throw retiredError()
    let tx: Tx<M>
    try {
      tx = begin(db, mode)
    } catch {
      throw new RecoveryStoreError('unavailable', 'Could not start a recovery transaction.')
    }
    let value: T
    try {
      value = await fn(tx)
    } catch (cause) {
      try {
        tx.abort()
      } catch {
        /* already finished */
      }
      await tx.done.catch(() => {})
      throw errorFromTransaction(tx, cause)
    }
    try {
      await tx.done
    } catch (cause) {
      throw errorFromTransaction(tx, cause)
    }
    return value
  }

  function readRecord(tx: Tx, draftId: string): Promise<DraftRecord | undefined> {
    return tx.objectStore(DRAFTS_STORE).get(draftId)
  }

  function readBoth(tx: Tx, draftId: string): Promise<[DraftRecord | undefined, DraftBodyRow | undefined]> {
    return Promise.all([readRecord(tx, draftId), tx.objectStore(BODIES_STORE).get(draftId)])
  }

  async function putPair(tx: WriteTx, record: DraftRecord, body: string): Promise<void> {
    await Promise.all([
      tx.objectStore(DRAFTS_STORE).put(record),
      tx.objectStore(BODIES_STORE).put({ draftId: record.draftId, generation: record.generation, body }),
    ])
  }

  async function deletePair(tx: WriteTx, draftId: string): Promise<void> {
    await Promise.all([tx.objectStore(DRAFTS_STORE).delete(draftId), tx.objectStore(BODIES_STORE).delete(draftId)])
  }

  /** Deletes a record, or leaves a tombstone for the emergency key that may still list it. */
  async function retire(tx: WriteTx, record: DraftRecord): Promise<void> {
    if (!record.emergencySource) return deletePair(tx, record.draftId)
    await Promise.all([
      tx.objectStore(BODIES_STORE).delete(record.draftId),
      tx.objectStore(DRAFTS_STORE).put(
        tombstoneRecord(
          record.draftId,
          { kind: record.kind, entityType: record.entityType, entityId: record.entityId, generation: record.generation, pageInstanceId: record.emergencySource },
          record.generation,
        ),
      ),
    ])
  }

  function newRecord(draftId: string, lineage: CreateLineage, generation: number, bodyLength: number): DraftRecord {
    const at = now()
    return {
      v: RECORD_VERSION,
      draftId,
      kind: lineage.kind,
      entityType: lineage.entityType,
      entityId: lineage.entityId,
      entityKey: entityKeyOf(lineage.kind, lineage.entityId),
      owner: { ...lineage.owner },
      generation,
      bodyLength,
      base: { ...lineage.base },
      pipeline: null,
      status: 'active',
      createdAt: at,
      updatedAt: at,
    }
  }

  function writeGeneration(input: WriteGenerationInput): Promise<WriteOutcome> {
    return run('readwrite', async (tx): Promise<WriteOutcome> => {
      const record = await readRecord(tx, input.draftId)
      if (!record) {
        if (!input.create) return 'missing'
        const created = newRecord(input.draftId, input.create, input.generation, input.body.length)
        if (input.pipeline !== undefined) created.pipeline = clonePipeline(input.pipeline)
        await putPair(tx, created, input.body)
        return 'ok'
      }
      if (!isSupportedRecord(record)) return 'unsupported'
      if (record.owner.pageInstanceId !== input.pageInstanceId) return 'not-owner'
      if (record.generation >= input.generation) return 'stale'
      const next: DraftRecord = {
        ...record,
        v: RECORD_VERSION,
        owner: { ...record.owner, paneId: input.paneId ?? record.owner.paneId },
        generation: input.generation,
        bodyLength: input.body.length,
        base: input.base ? { ...input.base } : record.base,
        pipeline: input.pipeline !== undefined ? clonePipeline(input.pipeline) : record.pipeline,
        status: 'active',
        updatedAt: now(),
      }
      await putPair(tx, next, input.body)
      return 'ok'
    })
  }

  function updateLineage(input: UpdateLineageInput): Promise<WriteOutcome> {
    return run('readwrite', async (tx): Promise<WriteOutcome> => {
      const record = await readRecord(tx, input.draftId)
      if (!record || record.status === 'discarded') return 'missing'
      if (!isSupportedRecord(record)) return 'unsupported'
      if (record.owner.pageInstanceId !== input.pageInstanceId) return 'not-owner'
      await tx.objectStore(DRAFTS_STORE).put({
        ...record,
        base: input.base ? { ...input.base } : record.base,
        pipeline: input.pipeline !== undefined ? clonePipeline(input.pipeline) : record.pipeline,
        updatedAt: now(),
      })
      return 'ok'
    })
  }

  function adopt(draftId: string, expectedPageInstanceId: string, owner: DraftOwner, expectedGeneration?: number): Promise<AdoptOutcome> {
    return run('readwrite', async (tx): Promise<AdoptOutcome> => {
      const record = await readRecord(tx, draftId)
      if (!record) return { outcome: 'missing' }
      if (!isSupportedRecord(record)) return { outcome: 'unsupported' }
      if (record.status === 'discarded') return { outcome: 'missing' }
      if (record.owner.pageInstanceId !== expectedPageInstanceId) return { outcome: 'conflict' }
      if (expectedGeneration !== undefined && record.generation !== expectedGeneration) return { outcome: 'conflict' }
      const next: DraftRecord = { ...record, owner: { ...owner }, updatedAt: now() }
      await tx.objectStore(DRAFTS_STORE).put(next)
      return { outcome: 'ok', record: next }
    })
  }

  function get(draftId: string): Promise<DraftRecord | null> {
    return run('readonly', async (tx) => (await readRecord(tx, draftId)) || null)
  }

  function getBody(draftId: string): Promise<DraftBodyRow | null> {
    return run('readonly', async (tx) => ((await tx.objectStore(BODIES_STORE).get(draftId)) as DraftBodyRow | undefined) || null)
  }

  function listAll(): Promise<DraftRecord[]> {
    return run('readonly', async (tx) => ((await tx.objectStore(DRAFTS_STORE).getAll()) as DraftRecord[]) || [])
  }

  function listByEntity(kind: DraftKind, entityId: string): Promise<DraftRecord[]> {
    const key = entityKeyOf(kind, entityId)
    return listAll().then((rows) => rows.filter((row) => row && row.entityKey === key && row.status !== 'discarded'))
  }

  function deleteIfAcknowledged(draftId: string, generation: number, body: string, expectedPageInstanceId?: string): Promise<DeleteOutcome> {
    return run('readwrite', async (tx): Promise<DeleteOutcome> => {
      const [record, row] = await readBoth(tx, draftId)
      if (!record) return 'missing'
      if (!isSupportedRecord(record)) return 'unsupported'
      if (expectedPageInstanceId !== undefined && record.owner.pageInstanceId !== expectedPageInstanceId) return 'kept'
      if (record.generation !== generation || !row || row.generation !== generation) return 'kept'
      if (!sameBody(row.body, body, compare)) return 'kept'
      await retire(tx, record)
      return 'deleted'
    })
  }

  function deleteIfEqual(draftId: string, body: string): Promise<DeleteOutcome> {
    return run('readwrite', async (tx): Promise<DeleteOutcome> => {
      const [record, row] = await readBoth(tx, draftId)
      if (!record) return 'missing'
      if (!isSupportedRecord(record)) return 'unsupported'
      if (!row || row.generation !== record.generation || !sameBody(row.body, body, compare)) return 'kept'
      await retire(tx, record)
      return 'deleted'
    })
  }

  function tombstoneRecord(draftId: string, tombstone: DiscardTombstone, storedGeneration: number): DraftRecord {
    const lineage: CreateLineage = {
      kind: tombstone.kind,
      entityType: tombstone.entityType,
      entityId: tombstone.entityId,
      owner: { runtimeId: null, pageInstanceId: tombstone.pageInstanceId, paneId: '', claimedAt: now() },
      base: UNKNOWN_BASE,
    }
    return { ...newRecord(draftId, lineage, Math.max(tombstone.generation, storedGeneration), 0), status: 'discarded' }
  }

  function discard(draftId: string, tombstone?: DiscardTombstone, expected?: DiscardExpectation): Promise<DeleteOutcome> {
    return run('readwrite', async (tx): Promise<DeleteOutcome> => {
      const record = await readRecord(tx, draftId)
      if (record && !isSupportedRecord(record)) return 'unsupported'
      if (expected) {
        if (!record || record.status === 'discarded') return 'missing'
        if (
          record.owner.pageInstanceId !== expected.pageInstanceId ||
          record.generation !== expected.generation ||
          record.status !== expected.status
        ) {
          return 'kept'
        }
      }
      if (!tombstone) {
        if (!record) return 'missing'
        await retire(tx, record)
        return 'deleted'
      }
      const stone = tombstoneRecord(draftId, tombstone, record ? record.generation : 0)
      // It answers both keys: the discarding page's and the one the merge came
      // from, whether the record still carries that mark or already became
      // that key's tombstone (an acknowledgement retires before this runs).
      const source = record ? (record.emergencySource ?? (record.status === 'discarded' ? record.owner.pageInstanceId : undefined)) : undefined
      if (source && source !== tombstone.pageInstanceId) stone.emergencySource = source
      await Promise.all([tx.objectStore(BODIES_STORE).delete(draftId), tx.objectStore(DRAFTS_STORE).put(stone)])
      return record ? 'deleted' : 'missing'
    })
  }

  function clearTombstone(draftId: string, pageInstanceId: string): Promise<DeleteOutcome> {
    return run('readwrite', async (tx): Promise<DeleteOutcome> => {
      const record = await readRecord(tx, draftId)
      if (!record) return 'missing'
      if (!isSupportedRecord(record)) return 'unsupported'
      const next: DraftRecord = { ...record, owner: { ...record.owner } }
      if (record.emergencySource === pageInstanceId) {
        delete next.emergencySource
      } else if (record.status === 'discarded' && record.owner.pageInstanceId === pageInstanceId) {
        // A tombstone answering a second key stays for that one.
        if (!record.emergencySource) {
          await deletePair(tx, draftId)
          return 'deleted'
        }
        next.owner.pageInstanceId = record.emergencySource
        delete next.emergencySource
      } else {
        return 'kept'
      }
      await tx.objectStore(DRAFTS_STORE).put(next)
      return 'kept'
    })
  }

  function tombstoneIfAbsent(draftId: string, tombstone: DiscardTombstone): Promise<'suppressed' | 'kept'> {
    return run('readwrite', async (tx): Promise<'suppressed' | 'kept'> => {
      if (await readRecord(tx, draftId)) return 'kept'
      await tx.objectStore(DRAFTS_STORE).put(tombstoneRecord(draftId, tombstone, 0))
      return 'suppressed'
    })
  }

  function applyEmergencyEntry(payload: EmergencyPayload, entry: EmergencyEntry): Promise<EmergencyOutcome> {
    return run('readwrite', async (tx): Promise<EmergencyOutcome> => {
      const record = await readRecord(tx, entry.draftId)
      if (record && !isSupportedRecord(record)) return 'deferred'
      // Explicitly discarded while this entry could not be cleared: never recreated.
      if (record && record.status === 'discarded') return 'suppressed'
      if (!record) {
        if (entry.committedGeneration === 0 && entry.lineage && entry.body !== null) {
          const lineage: CreateLineage = {
            kind: entry.kind,
            entityType: entry.entityType,
            entityId: entry.entityId,
            owner: { ...entry.lineage.owner, claimedAt: entry.lineage.createdAt },
            base: entry.lineage.base,
          }
          const created = newRecord(entry.draftId, lineage, entry.generation, entry.body.length)
          created.createdAt = entry.lineage.createdAt
          created.pipeline = clonePipeline(entry.lineage.pipeline ?? null)
          created.emergencySource = payload.pageInstanceId
          await putPair(tx, created, entry.body)
          return 'created'
        }
        // No record and nothing to create it from: either a guard covered
        // this generation (null body), or the lineage was discarded by the
        // user after it was committed. An explicit discard wins.
        return 'dropped'
      }
      if (record.owner.pageInstanceId === payload.pageInstanceId) {
        if (record.generation >= entry.generation) return 'noop'
        if (entry.body === null) {
          await tx.objectStore(DRAFTS_STORE).put({ ...record, status: 'tail-missing', updatedAt: now() })
          return 'tail-missing'
        }
        // Same as an ordinary write of this generation: the entry's base and
        // pane are the writer's at the time, newer than the record's.
        await putPair(
          tx,
          {
            ...record,
            generation: entry.generation,
            bodyLength: entry.body.length,
            status: 'active',
            updatedAt: now(),
            ...(entry.lineage
              ? { base: { ...entry.lineage.base }, owner: { ...record.owner, paneId: entry.lineage.owner.paneId } }
              : {}),
            ...(entry.lineage && entry.lineage.pipeline !== undefined
              ? { pipeline: clonePipeline(entry.lineage.pipeline) }
              : {}),
          },
          entry.body,
        )
        return 'written'
      }
      // Adopted by another page since. Never overwrite the adopter: the tail
      // becomes its own lineage, with the base the dead editor had.
      if (entry.body === null) return 'dropped'
      const forkId = forkedDraftId(entry.draftId, entry.generation)
      if (await readRecord(tx, forkId)) return 'noop'
      const lineage: CreateLineage = {
        kind: entry.kind,
        entityType: entry.entityType,
        entityId: entry.entityId,
        owner: {
          runtimeId: payload.runtimeId,
          pageInstanceId: payload.pageInstanceId,
          paneId: entry.lineage ? entry.lineage.owner.paneId : record.owner.paneId,
          claimedAt: payload.at,
        },
        base: entry.lineage ? entry.lineage.base : record.base,
      }
      const forked = newRecord(forkId, lineage, entry.generation, entry.body.length)
      forked.emergencySource = payload.pageInstanceId
      await putPair(tx, forked, entry.body)
      return 'forked'
    })
  }

  return {
    writeGeneration,
    updateLineage,
    adopt,
    get,
    getBody,
    listByEntity,
    listAll,
    deleteIfAcknowledged,
    deleteIfEqual,
    discard,
    clearTombstone,
    tombstoneIfAbsent,
    applyEmergencyEntry,
    lastDurability: () => lastMode,
    close,
    retire() {
      retired = true
      close()
    },
    remove() {
      retired = true
      close()
      if (!factory) return
      try {
        factory.deleteDatabase(name)
      } catch {
        /* the removal that marked the scope reports what it could not delete */
      }
    },
    isRetired: () => retired,
  }

  function close(): void {
    const db = handle
    handle = null
    dbPromise = null
    if (db) {
      try {
        db.close()
      } catch {
        /* ignore */
      }
    }
  }
}
