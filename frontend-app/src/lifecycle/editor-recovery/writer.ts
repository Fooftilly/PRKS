/**
 * Page-level writer registry: one coalescing writer per editor lineage.
 *
 * INV-DRAFT-1: while a writer reports a draft, its newest generation is either
 * committed to recovery storage, held by the emergency entry plan (only while
 * localStorage has shown it can take the planned payload), or covered
 * by an armed leave guard. A generation in none of those reads `unprotected`.
 *
 * Coalescer, per lineage: at most one write in flight; a newer generation
 * while one is in flight replaces the pending one, and the newest is written
 * when the write completes; older or equal generations are ignored.
 * - Ordinary bodies (<= 256 Ki chars): first write after 300 ms idle, at most
 *   1 s after the first unrecorded change.
 * - Large bodies: the write starts on the next task and the leave guard is
 *   armed from the first uncommitted generation until that generation commits.
 *
 * The registry, not TabContext timers, owns the writes, so releasing a writer
 * finishes its last write instead of cancelling it. A writer that finds its
 * lineage owned by another page or removed moves its newest generation to a
 * fresh lineage; it never overwrites or drops. `beforeunload` is registered
 * only while some writer needs the guard, and `pagehide` /
 * `visibilitychange` only while some writer is pending.
 */

import { jsonEscapeExtra, planEmergency, writeEmergency, type EmergencyStorage, type EmergencyWriteResult } from './emergency'
import type { PageIdentity } from './identity'
import type { DeleteOutcome, RecoveryStore, RecoveryStoreErrorCode } from './store'
import { RecoveryStoreError } from './store'
import {
  EMERGENCY_ENTRY_OVERHEAD_CHARS,
  EMERGENCY_VERSION,
  IDLE_WRITE_MS,
  LARGE_BODY_CHARS,
  MAX_WRITE_WAIT_MS,
  RETRY_FIRST_MS,
  RETRY_MAX_MS,
  UNKNOWN_BASE,
  emergencyKeyOf,
  isEarlierLibrary,
  reservationKeyOf,
  reservationValue,
  mintId,
  type DraftBase,
  type DraftEntityType,
  type DraftKind,
  type DraftOwner,
  type DraftPipeline,
  type DraftRecord,
  type EmergencyEntry,
  type EmergencyPayload,
  type RandomSource,
} from './schema'

export type WriterState = 'clean' | 'pending' | 'protected' | 'unprotected'

export interface Scheduler {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export interface ListenerTarget {
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
}

export interface VisibilityTarget extends ListenerTarget {
  readonly visibilityState: string
}

export type WriterEvent =
  | { type: 'ownership-lost'; sessionKey: string; oldDraftId: string; newDraftId: string; reason: string }
  | { type: 'unprotected'; sessionKey: string; draftId: string; code: RecoveryStoreErrorCode | 'unknown' }
  | { type: 'protected'; sessionKey: string; draftId: string; generation: number }

export interface WriterRegistryOptions {
  store: RecoveryStore
  identity: Pick<PageIdentity, 'pageInstanceId' | 'names' | 'current' | 'setLineageResponder'> & Partial<Pick<PageIdentity, 'setContestListener'>>
  scheduler?: Scheduler
  now?: () => number
  random?: RandomSource
  /** `window`: beforeunload and pagehide. */
  window?: ListenerTarget | null
  /** `document`: visibilitychange. */
  document?: VisibilityTarget | null
  /** `localStorage` for the emergency entry. */
  emergencyStorage?: EmergencyStorage | null
  onEvent?: (event: WriterEvent) => void
  /**
   * The Library epoch this page loaded (#629): stamped on every base a
   * writer records. A lineage of another epoch is never adopted.
   */
  epoch?: string | null
}

export interface OpenWriterInput {
  kind: DraftKind
  entityType: DraftEntityType
  entityId: string
  paneId: string
  /** Distinguishes sessions for self-live vs other-live; defaults to a fresh id. */
  sessionKey?: string
  base?: DraftBase
}

export interface DraftWriter {
  readonly sessionKey: string
  draftId(): string | null
  state(): WriterState
  committedGeneration(): number
  needsLeaveGuard(): boolean
  heldByEmergency(): boolean
  /**
   * The acknowledged base the newest body was typed against. Carried by the
   * next write; with nothing pending, a stored lineage is updated in place.
   */
  setBase(base: DraftBase): void
  /** Relationship to the save pipeline (informational). Persisted like `setBase`. */
  setPipeline(pipeline: DraftPipeline | null): void
  setPane(paneId: string): void
  /** Reports the editor's newest generation; never reads the editor itself. */
  edit(generation: number, body: string): void
  /** Starts the pending write now and resolves when the newest generation committed or failed. */
  flush(): Promise<void>
  /** Finishes the last write, then leaves the registry. The lineage stays for recovery. */
  release(): Promise<void>
  /** Clears the lineage only if the stored generation and exact body match the acknowledgement. */
  acknowledged(generation: number, body: string): Promise<DeleteOutcome | 'none'>
  /** Explicit user discard. */
  discard(): Promise<void>
}

export interface WriterRegistry {
  openWriter(input: OpenWriterInput): DraftWriter
  /** Compare-and-set adoption of an orphan; null when another page won. */
  adopt(record: DraftRecord, input: Omit<OpenWriterInput, 'kind' | 'entityType' | 'entityId' | 'base'>): Promise<DraftWriter | null>
  ownerOf(draftId: string): string | null
  writers(): DraftWriter[]
  leaveGuardActive(): boolean
  emergencyListenersActive(): boolean
  /** The synchronous unload write, also callable directly by tests. */
  writeEmergencyNow(): EmergencyWriteResult | 'nothing-pending' | 'unavailable'
  /**
   * The browser scope was signed out or replaced (#629): later edits, writers
   * and adoptions are ignored; text already typed is written once more to the
   * emergency key and every pending write is finished, so no text typed under
   * the account is lost, even one too large for the emergency key. A write
   * that fails keeps its retries and the leave guard; the registry disposes
   * only once nothing is pending, so this resolves only then. Never rejects.
   */
  retire(): Promise<void>
  dispose(): void
}

interface Pending {
  generation: number
  body: string
}

/** Worst-case reservation char on every engine (see canHold). */
const RESERVATION_FILLER = '\u0101'
/** Most slack a reservation takes beyond the payload it covers. */
const RESERVATION_STEP_CHARS = 64 * 1024

const defaultScheduler: Scheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

function codeOf(error: unknown): RecoveryStoreErrorCode | 'unknown' {
  return error instanceof RecoveryStoreError ? error.code : 'unknown'
}

export function createWriterRegistry(options: WriterRegistryOptions): WriterRegistry {
  const { store, identity } = options
  const scheduler = options.scheduler || defaultScheduler
  const now = options.now || Date.now
  const random = options.random || globalThis.crypto
  const win = options.window === undefined ? (typeof window !== 'undefined' ? window : null) : options.window
  const doc = options.document === undefined ? (typeof document !== 'undefined' ? document : null) : options.document
  const storage = options.emergencyStorage === undefined ? defaultLocalStorage() : options.emergencyStorage
  const emit = options.onEvent || (() => {})
  const names = identity.names
  const supersededPrefix = names.supersededPrefix
  const emergencyKey = emergencyKeyOf(names, identity.pageInstanceId)
  const reservationKey = reservationKeyOf(names, identity.pageInstanceId)
  const pageEpoch = options.epoch ?? null
  /** A base as this page records it: under the epoch it loaded. */
  const stamped = (base: DraftBase): DraftBase => ({ ...base, epoch: pageEpoch })

  const live = new Set<WriterImpl>()
  /** Writers whose body the budget plan puts in the emergency entry. */
  let planned = new Set<WriterImpl>()
  /** `planned`, but only while emergency storage has shown it can keep those bodies; otherwise empty. */
  let held = new Set<WriterImpl>()
  /**
   * Chars of filler this page keeps written under its reservation key while
   * something is pending. A body counts as held only when the planned payload
   * fits within it. The quota stays occupied, so no other write, from this
   * page or another, can take it; at hide the reservation is swapped for the
   * real payload. Blocked, missing or too-full storage leaves the leave guard
   * armed before unload instead of discovering the failure at pagehide.
   */
  let reservedChars = 0
  /**
   * Set at pagehide: the page is going away (or into the back/forward cache),
   * so it does not reserve again after its emergency write; a reservation
   * left by a closed page would only hold quota until a later page cleans it.
   * Cleared at pageshow, which re-plans.
   */
  let hiding = false
  /** Set when a real emergency write could not keep every planned body; cleared by a full write. */
  let distrusted = false
  let guardOn = false
  let emergencyOn = false
  let emergencyWritten = false
  /** Draft ids in the emergency key as last written. */
  let emergencyIds = new Set<string>()
  /** Discarded lineages a stale emergency key still lists; each has a tombstone record. */
  const tombstoned = new Set<string>()
  let refreshingEmergency = false
  let disposed = false
  /** Retiring: text typed so far is finished, nothing new is taken. */
  let frozen = false
  /** A retirement waiting for every pending write to commit. */
  let drained: (() => void) | null = null
  /**
   * Stored generations known to be superseded by the server, still waiting
   * for their removal: never adopted, so never restored. A removal storage
   * refused is also written to localStorage, so a later page honours it and
   * finishes the removal.
   */
  const superseded = new Map<string, number>()
  /**
   * Superseded generations whose mark localStorage refused: only this page
   * knows to suppress them, so leaving stays guarded until the delete lands.
   */
  const unrecorded = new Set<string>()

  interface SupersededMark {
    draftId: string
    pageInstanceId: string
    generation: number
  }

  function parseSupersededMark(draftId: string, raw: string | null): SupersededMark | null {
    if (!raw) return null
    try {
      const value: unknown = JSON.parse(raw)
      if (!value || typeof value !== 'object') return null
      const { pageInstanceId, generation } = value as { pageInstanceId?: unknown; generation?: unknown }
      if (typeof pageInstanceId !== 'string' || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0) return null
      return { draftId, pageInstanceId, generation }
    } catch {
      return null
    }
  }

  function readSupersededMark(draftId: string): SupersededMark | null {
    try {
      return storage ? parseSupersededMark(draftId, storage.getItem(supersededPrefix + draftId)) : null
    } catch {
      return null
    }
  }

  function readSupersededMarks(): SupersededMark[] {
    const marks: SupersededMark[] = []
    try {
      if (!storage) return marks
      const ids: string[] = []
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i)
        if (key && key.startsWith(supersededPrefix)) ids.push(key.slice(supersededPrefix.length))
      }
      for (const id of ids) {
        const mark = readSupersededMark(id)
        if (mark) marks.push(mark)
      }
    } catch {
      // Unreadable storage: nothing to honour beyond this page's own map.
    }
    return marks
  }

  function markSuperseded(mark: SupersededMark): void {
    superseded.set(mark.draftId, Math.max(mark.generation, superseded.get(mark.draftId) || 0))
    const prior = readSupersededMark(mark.draftId)
    if (prior && prior.generation >= mark.generation) return
    try {
      if (!storage) throw new Error('no localStorage')
      storage.setItem(supersededPrefix + mark.draftId, JSON.stringify({ pageInstanceId: mark.pageInstanceId, generation: mark.generation }))
    } catch {
      // Only this page can suppress it now: guard leaving until it is deleted.
      unrecorded.add(mark.draftId)
      changed()
    }
  }

  function unmarkSuperseded(draftId: string, generation: number): void {
    if ((superseded.get(draftId) || 0) <= generation) superseded.delete(draftId)
    if (unrecorded.delete(draftId)) changed()
    const mark = readSupersededMark(draftId)
    if (!mark || mark.generation > generation) return
    try {
      if (storage) storage.removeItem(supersededPrefix + draftId)
    } catch {
      // Left for a later sweep, which finds the record gone and clears it.
    }
  }

  /**
   * Removes one superseded generation by exact owner, generation and status.
   * Resolves true when it is gone or no longer that generation (someone else
   * owns it now); throws while storage refuses.
   */
  async function removeSupersededRecord(mark: SupersededMark): Promise<void> {
    superseded.set(mark.draftId, Math.max(mark.generation, superseded.get(mark.draftId) || 0))
    await store.discard(mark.draftId, undefined, { pageInstanceId: mark.pageInstanceId, generation: mark.generation, status: 'active' })
    unmarkSuperseded(mark.draftId, mark.generation)
  }

  /** Startup: finish the removals an earlier page could not, retrying with backoff. */
  function sweepSuperseded(marks: SupersededMark[], delay: number): void {
    if (!marks.length || disposed) return
    void Promise.all(
      marks.map((mark) =>
        removeSupersededRecord(mark).then(
          () => null,
          () => mark,
        ),
      ),
    ).then((results) => {
      const left = results.filter((m): m is SupersededMark => m !== null)
      if (!left.length || disposed) return
      const next = delay ? Math.min(delay * 2, RETRY_MAX_MS) : RETRY_FIRST_MS
      scheduler.set(() => sweepSuperseded(left, next), next)
    }).catch(() => undefined)
  }

  function onBeforeUnload(event: Event): void {
    event.preventDefault()
    ;(event as BeforeUnloadEvent).returnValue = ''
  }
  function onPageHide(): void {
    hiding = true
    writeEmergencyNow()
  }
  function onPageShow(): void {
    if (!hiding) return
    hiding = false
    changed()
  }
  function onVisibility(): void {
    if (doc && doc.visibilityState === 'hidden') writeEmergencyNow()
    else onResume()
  }
  /**
   * Back from hidden or frozen, or another page claimed this runtime: write
   * the reservation again before counting on it. Without Web Locks a page
   * that claimed this runtime while this one could not answer may have
   * removed it, taking a frozen or busy page for a closed one.
   */
  function onResume(): void {
    if (hiding || reservedChars === 0) return
    reservedChars = 0
    changed()
  }
  identity.setLineageResponder((draftId) => ownerOf(draftId) !== null)
  if (identity.setContestListener) identity.setContestListener(onResume)

  function ownerOf(draftId: string): string | null {
    for (const w of live) if (w.currentDraftId() === draftId) return w.sessionKey
    return null
  }

  function pendingWriters(): WriterImpl[] {
    return [...live].filter((w) => w.pendingBody() !== null)
  }

  /** Recomputes the emergency plan, the listeners and the stored key after any writer state change. */
  function changed(): void {
    if (disposed) return
    const pending = pendingWriters()
    if (drained && !pending.length) drained()
    planHeld(pending)
    setGuard(pending.some((w) => w.needsLeaveGuard()) || unrecorded.size > 0)
    setEmergencyListeners(pending.length > 0)
    refreshEmergencyKey(pending)
  }

  function planHeld(pending: WriterImpl[]): void {
    const lengths = pending.map((w) => (w.pendingBody() as Pending).body.length)
    const plan = planEmergency(lengths)
    planned = new Set(pending.filter((_, i) => plan.has(i)))
    held = pending.length && !hiding && canHold(payloadChars(pending.length)) ? planned : new Set()
  }

  function setGuard(needGuard: boolean): void {
    if (win && needGuard !== guardOn) {
      if (needGuard) win.addEventListener('beforeunload', onBeforeUnload)
      else win.removeEventListener('beforeunload', onBeforeUnload)
    }
    guardOn = needGuard
  }

  function setEmergencyListeners(needEmergency: boolean): void {
    if (needEmergency !== emergencyOn) {
      const method = needEmergency ? 'addEventListener' : 'removeEventListener'
      if (win) {
        win[method]('pagehide', onPageHide)
        win[method]('pageshow', onPageShow)
      }
      if (doc) {
        doc[method]('visibilitychange', onVisibility)
        doc[method]('resume', onResume)
      }
      if (!needEmergency) {
        releaseReservation()
        hiding = false
      }
    }
    emergencyOn = needEmergency
  }

  /**
   * An entry whose writer committed, was discarded or moved lineage must not
   * outlive it: merged after a crash it could recreate a discarded draft.
   */
  function refreshEmergencyKey(pending: WriterImpl[]): void {
    if (!emergencyWritten || !storage || refreshingEmergency) return
    if (!pending.length) {
      removeEmergencyKey()
      return
    }
    const current = new Set(pending.map((w) => w.currentDraftId()))
    if (![...emergencyIds].some((id) => !current.has(id))) return
    refreshingEmergency = true
    try {
      if (writeEmergencyNow() === 'failed') removeEmergencyKey()
    } finally {
      refreshingEmergency = false
    }
  }

  function removeEmergencyKey(): void {
    if (!storage) return
    try {
      storage.removeItem(emergencyKey)
      emergencyWritten = false
      emergencyIds = new Set()
      releaseTombstones()
    } catch {
      // Removal refused: overwrite with no entries, so a stale first-generation
      // entry can never recreate a draft that was discarded or acknowledged.
      const claim = identity.current()
      const empty: EmergencyPayload = {
        v: EMERGENCY_VERSION,
        pageInstanceId: identity.pageInstanceId,
        runtimeId: claim ? claim.runtimeId : null,
        at: now(),
        entries: [],
      }
      if (writeEmergency(storage, emergencyKey, empty) !== 'failed') {
        emergencyWritten = false
        emergencyIds = new Set()
        releaseTombstones()
      }
    }
  }

  /** Drops the tombstones whose lineage the emergency key no longer lists. */
  function releaseTombstones(): void {
    for (const draftId of [...tombstoned]) {
      if (emergencyWritten && emergencyIds.has(draftId)) continue
      tombstoned.delete(draftId)
      store.clearTombstone(draftId, identity.pageInstanceId).catch(() => {
        /* a leftover tombstone only suppresses; it is never a candidate */
      })
    }
  }

  /**
   * Serialized size of the planned payload: each planned body with its exact
   * JSON escaping (counted once per generation), plus per-entry metadata.
   */
  function payloadChars(entries: number): number {
    let chars = entries * EMERGENCY_ENTRY_OVERHEAD_CHARS
    for (const w of planned) chars += w.serializedBodyChars()
    return chars
  }

  /**
   * Whether this page's reservation covers a payload of `chars`. Beyond what
   * is reserved it grows the reservation by up to RESERVATION_STEP_CHARS of
   * slack (then to the exact size), so typing does not rewrite it on every
   * keystroke while a large note never holds twice its size of other writes'
   * quota. Only a page whose runtime claim has settled reserves: its page
   * lock is held by then, so no live page's reservation reads as gone. The
   * value is tagged with the runtime id, so without Web Locks a later page
   * that claims this runtime removes it once this page is gone.
   */
  function canHold(chars: number): boolean {
    const claim = identity.current()
    if (!storage || distrusted || !claim) return false
    if (chars <= reservedChars) return true
    for (const size of [chars + Math.min(chars, RESERVATION_STEP_CHARS), chars]) {
      try {
        // A filler above U+00FF on purpose: Chromium stores an all-Latin-1
        // value at 1 byte per char and anything else at 2, and its quota counts
        // bytes, so an ASCII filler would reserve half of what a real note needs.
        storage.setItem(reservationKey, reservationValue(claim.runtimeId, RESERVATION_FILLER.repeat(size)))
        reservedChars = size
        return true
      } catch {
        /* blocked or over quota at this size */
      }
    }
    return false
  }

  function releaseReservation(): void {
    if (!storage || reservedChars === 0) return
    reservedChars = 0
    try {
      storage.removeItem(reservationKey)
    } catch {
      /* a later page removes it once Web Locks or a claim of this runtime show this page gone */
    }
  }

  function noteEmergencyResult(result: EmergencyWriteResult | 'unavailable'): void {
    if (result === 'written') {
      distrusted = false
    } else {
      // Bodies were dropped or nothing was stored: guard every pending body
      // until a full write succeeds again.
      distrusted = true
    }
    // The reservation was spent on this write: re-plan, which reserves again
    // for what is still pending or arms the guard.
    changed()
  }

  function writeEmergencyNow(): EmergencyWriteResult | 'nothing-pending' | 'unavailable' {
    const pending = pendingWriters()
    if (!pending.length) return 'nothing-pending'
    if (!storage) {
      noteEmergencyResult('unavailable')
      return 'unavailable'
    }
    const claim = identity.current()
    const payload: EmergencyPayload = {
      v: EMERGENCY_VERSION,
      pageInstanceId: identity.pageInstanceId,
      runtimeId: claim ? claim.runtimeId : null,
      at: now(),
      entries: pending.map((w) => w.emergencyEntry(planned.has(w))),
    }
    // The reserved quota becomes the payload's: free it in the same task, then write.
    releaseReservation()
    const result = writeEmergency(storage, emergencyKey, payload)
    if (result !== 'failed') {
      emergencyWritten = true
      emergencyIds = new Set(payload.entries.map((e) => e.draftId))
      releaseTombstones()
    }
    noteEmergencyResult(result)
    return result
  }

  class WriterImpl implements DraftWriter {
    readonly sessionKey: string
    private readonly kind: DraftKind
    private readonly entityType: DraftEntityType
    private readonly entityId: string
    private paneId: string
    private base: DraftBase
    private pipelineState: DraftPipeline | null = null
    /** Base or pipeline changed since the stored record last carried them. */
    private metaDirty = false
    private lineageId: string | null = null
    private lineageCreatedAt = 0
    /** A record for `lineageId` exists that this page owns (created or adopted). */
    private lineageStored = false
    private committed = 0
    private lastSeen = 0
    private latest: Pending | null = null
    private status: WriterState = 'clean'
    private inFlight: Promise<void> | null = null
    private writeRequested = false
    private failedGeneration = 0
    private idleTimer: unknown = null
    private maxWaitTimer: unknown = null
    private nextTaskTimer: unknown = null
    private retryTimer: unknown = null
    private retryDelay = 0
    /** Retries removing a stored generation the server already superseded. */
    private cleanupTimer: unknown = null
    private released = false
    private readonly cleared = new Set<string>()

    constructor(input: OpenWriterInput) {
      this.sessionKey = input.sessionKey || mintId('d', random).replace(/^d-/, 's-')
      this.kind = input.kind
      this.entityType = input.entityType
      this.entityId = input.entityId
      this.paneId = input.paneId
      this.base = stamped(input.base || UNKNOWN_BASE)
    }

    adoptRecord(record: DraftRecord): void {
      this.lineageId = record.draftId
      this.lineageCreatedAt = record.createdAt
      this.lineageStored = true
      this.committed = record.generation
      this.lastSeen = record.generation
      this.base = { ...record.base }
      this.pipelineState = record.pipeline
      this.status = 'protected'
    }

    currentDraftId(): string | null {
      return this.lineageId
    }
    pendingBody(): Pending | null {
      return this.latest
    }
    private escapeCache: { generation: number; chars: number } | null = null
    /** The pending body's length once JSON-serialized; recounted only when the generation changes. */
    serializedBodyChars(): number {
      const pending = this.latest
      if (!pending) return 0
      if (!this.escapeCache || this.escapeCache.generation !== pending.generation) {
        this.escapeCache = { generation: pending.generation, chars: pending.body.length + 2 + jsonEscapeExtra(pending.body) }
      }
      return this.escapeCache.chars
    }
    draftId(): string | null {
      return this.lineageId
    }
    state(): WriterState {
      return this.status
    }
    committedGeneration(): number {
      return this.committed
    }
    heldByEmergency(): boolean {
      return held.has(this)
    }
    needsLeaveGuard(): boolean {
      if (!this.latest) return false
      if (this.status === 'unprotected') return true
      return !held.has(this)
    }
    setBase(base: DraftBase): void {
      this.base = stamped(base)
      this.metaChanged()
    }
    setPipeline(pipeline: DraftPipeline | null): void {
      this.pipelineState = pipeline
      this.metaChanged()
    }

    /**
     * A pending or in-flight write carries the new metadata; otherwise a
     * stored lineage gets a metadata-only update through the same one-at-a-time
     * slot, so it never races a body write.
     */
    private metaChanged(): void {
      this.metaDirty = true
      if (this.released || disposed || !this.lineageStored || !this.lineageId) return
      if (this.inFlight || this.latest) return
      this.startMeta()
    }

    private startMeta(): void {
      const draftId = this.lineageId
      if (!draftId || !this.lineageStored) return
      this.metaDirty = false
      let failed = false
      const attempt = store
        .updateLineage({ draftId, pageInstanceId: identity.pageInstanceId, base: this.base, pipeline: this.pipelineState })
        .then(
          () => {
            /* not-owner or missing: the next body write moves to a fresh lineage */
          },
          () => {
            // Kept for the next write or change; not retried in a loop.
            failed = true
            if (this.lineageId === draftId) this.metaDirty = true
          },
        )
        .finally(() => {
          this.inFlight = null
          if (this.writeRequested && this.latest) {
            this.writeRequested = false
            this.startWrite()
          } else if (this.metaDirty && !failed && !this.latest) {
            this.metaChanged()
          }
        })
      this.inFlight = attempt
    }
    setPane(paneId: string): void {
      this.paneId = paneId
    }

    private owner(): DraftOwner {
      const claim = identity.current()
      return {
        runtimeId: claim ? claim.runtimeId : null,
        pageInstanceId: identity.pageInstanceId,
        paneId: this.paneId,
        claimedAt: now(),
      }
    }

    private startLineage(): void {
      this.lineageId = mintId('d', random)
      this.lineageCreatedAt = now()
      this.lineageStored = false
      this.committed = 0
    }

    private clearTimers(): void {
      for (const handle of [this.idleTimer, this.maxWaitTimer, this.nextTaskTimer]) {
        if (handle !== null) scheduler.clear(handle)
      }
      this.idleTimer = null
      this.maxWaitTimer = null
      this.nextTaskTimer = null
    }

    private clearRetry(): void {
      if (this.retryTimer !== null) scheduler.clear(this.retryTimer)
      this.retryTimer = null
    }

    edit(generation: number, body: string): void {
      if (this.released || disposed || frozen) return
      if (!(generation > this.lastSeen)) return
      this.lastSeen = generation
      if (!this.lineageId) this.startLineage()
      this.latest = { generation, body }
      if (this.status !== 'unprotected') this.status = 'pending'
      if (body.length > LARGE_BODY_CHARS) {
        if (this.idleTimer !== null) scheduler.clear(this.idleTimer)
        if (this.maxWaitTimer !== null) scheduler.clear(this.maxWaitTimer)
        this.idleTimer = null
        this.maxWaitTimer = null
        if (this.inFlight) this.writeRequested = true
        else if (this.nextTaskTimer === null) this.nextTaskTimer = scheduler.set(() => this.startWrite(), 0)
      } else {
        if (this.idleTimer !== null) scheduler.clear(this.idleTimer)
        this.idleTimer = scheduler.set(() => this.startWrite(), IDLE_WRITE_MS)
        if (this.maxWaitTimer === null) this.maxWaitTimer = scheduler.set(() => this.startWrite(), MAX_WRITE_WAIT_MS)
      }
      changed()
    }

    private startWrite(): void {
      this.clearTimers()
      if (this.inFlight) {
        this.writeRequested = true
        return
      }
      const pending = this.latest
      const draftId = this.lineageId
      if (!pending || !draftId) return
      const create = this.lineageStored
        ? undefined
        : { kind: this.kind, entityType: this.entityType, entityId: this.entityId, owner: this.owner(), base: this.base }
      this.metaDirty = false
      const attempt = store
        .writeGeneration({
          draftId,
          pageInstanceId: identity.pageInstanceId,
          generation: pending.generation,
          body: pending.body,
          paneId: this.paneId,
          base: this.base,
          pipeline: this.pipelineState,
          create,
        })
        .then(
          (outcome) => {
            if (this.lineageId !== draftId) {
              this.writeRequested = true
              return
            }
            if (outcome === 'ok') {
              this.lineageStored = true
              this.committed = pending.generation
              this.failedGeneration = 0
              this.retryDelay = 0
              this.clearRetry()
              if (this.latest && this.latest.generation === pending.generation) {
                this.latest = null
                this.status = 'protected'
                emit({ type: 'protected', sessionKey: this.sessionKey, draftId, generation: pending.generation })
              } else {
                // A newer generation arrived meanwhile. A large one is written
                // now; an ordinary one keeps its idle / max-wait timers.
                this.status = 'pending'
                if (this.latest && this.latest.body.length > LARGE_BODY_CHARS) this.writeRequested = true
              }
              return
            }
            // Owned by another page, removed, or newer elsewhere: never write into it again.
            this.startLineage()
            if (!this.cleared.has(draftId)) {
              emit({ type: 'ownership-lost', sessionKey: this.sessionKey, oldDraftId: draftId, newDraftId: this.lineageId as string, reason: outcome })
            }
            this.writeRequested = true
          },
          (error: unknown) => {
            if (this.lineageId !== draftId) {
              // Detached (discarded or acknowledged) meanwhile: write the newer lineage, if any.
              this.writeRequested = true
              return
            }
            this.failedGeneration = pending.generation
            if (this.latest) this.status = 'unprotected'
            emit({ type: 'unprotected', sessionKey: this.sessionKey, draftId, code: codeOf(error) })
            this.scheduleRetry()
          },
        )
        .finally(() => {
          this.inFlight = null
          const again = this.writeRequested && this.latest !== null
          this.writeRequested = false
          if (again) this.startWrite()
          else if (this.metaDirty && !this.latest) this.metaChanged()
          changed()
          this.leaveIfDone()
        })
      this.inFlight = attempt
    }

    private scheduleRetry(): void {
      if (disposed) return
      this.clearRetry()
      this.retryDelay = this.retryDelay ? Math.min(this.retryDelay * 2, RETRY_MAX_MS) : RETRY_FIRST_MS
      this.retryTimer = scheduler.set(() => {
        this.retryTimer = null
        this.startWrite()
      }, this.retryDelay)
    }

    async flush(): Promise<void> {
      for (let round = 0; round < 16; round++) {
        if (this.inFlight) {
          await this.inFlight
          continue
        }
        if (!this.latest) return
        if (this.status === 'unprotected' && this.failedGeneration === this.latest.generation && round > 0) return
        this.startWrite()
        if (!this.inFlight) return
      }
    }

    async release(): Promise<void> {
      if (this.released) return
      await this.flush()
      this.released = true
      // A generation that still failed to commit stays registered (emergency
      // entry, leave guard, retry) until it commits; only then does it leave.
      this.leaveIfDone()
    }

    leaveIfDone(): void {
      if (!this.released || this.latest) return
      this.clearTimers()
      this.clearRetry()
      live.delete(this)
      changed()
    }

    async acknowledged(generation: number, body: string): Promise<DeleteOutcome | 'none'> {
      // A write of this (or a newer) generation may still be pending: let the
      // record reach it so the exact compare-and-delete can match.
      if (this.latest && this.latest.generation <= generation) await this.flush()
      else if (this.inFlight) await this.inFlight
      const draftId = this.lineageId
      if (!draftId) return 'none'
      let outcome: DeleteOutcome
      try {
        outcome = await store.deleteIfAcknowledged(draftId, generation, body)
      } catch (error) {
        if (!this.ackedUncommitted(draftId, generation, body)) throw error
        outcome = 'kept'
      }
      if (outcome !== 'deleted' && this.ackedUncommitted(draftId, generation, body)) {
        // Recovery storage never took this exact generation, but the server
        // now holds it: nothing is left to protect, so the warning and the
        // leave guard end. The stored older generation of this lineage is
        // superseded by it and goes too, while this page still owns it.
        const stored = this.lineageStored ? this.committed : 0
        this.clearTimers()
        this.clearRetry()
        this.latest = null
        this.cleared.add(draftId)
        this.lineageId = null
        this.lineageStored = false
        this.committed = 0
        this.failedGeneration = 0
        this.retryDelay = 0
        this.status = 'clean'
        changed()
        if (stored) await this.removeSuperseded(draftId, stored, 0)
        else await this.tombstoneIfListed(draftId)
        return 'deleted'
      }
      if (outcome === 'deleted' && this.lineageId === draftId) {
        this.cleared.add(draftId)
        if (this.latest) {
          this.startLineage()
        } else {
          this.lineageId = null
          this.lineageStored = false
          this.committed = 0
          this.status = 'clean'
        }
        changed()
      }
      if (outcome === 'deleted') await this.tombstoneIfListed(draftId)
      return outcome
    }

    /**
     * Removes this page's stored older generation once the server holds a newer
     * one. A store that refuses is retried in the background with backoff,
     * without the leave guard: the text is already on the server.
     */
    private async removeSuperseded(draftId: string, generation: number, delay: number): Promise<void> {
      // Until it is gone, it is never adopted again: it is not unsaved text.
      // Recorded before the delete starts, where a later page can see it: a
      // reload can abort the delete before it settles. Cleared once it lands.
      const mark = { draftId, pageInstanceId: identity.pageInstanceId, generation }
      if (delay === 0) markSuperseded(mark)
      try {
        await removeSupersededRecord(mark)
      } catch {
        // Retried here for as long as this page lives: a released pane leaves
        // the record behind.
        if (disposed) return
        const next = delay ? Math.min(delay * 2, RETRY_MAX_MS) : RETRY_FIRST_MS
        this.cleanupTimer = scheduler.set(() => {
          this.cleanupTimer = null
          this.removeSuperseded(draftId, generation, next).catch(() => undefined)
        }, next)
        return
      }
      await this.tombstoneIfListed(draftId)
    }

    /** The newest generation, never committed to recovery storage, is exactly what was acknowledged. */
    private ackedUncommitted(draftId: string, generation: number, body: string): boolean {
      return this.lineageId === draftId && !!this.latest && this.latest.generation === generation && this.latest.body === body && !this.inFlight
    }

    async discard(): Promise<void> {
      this.clearTimers()
      this.clearRetry()
      this.latest = null
      // Detach before waiting: an edit that arrives during the wait starts a
      // fresh lineage, and the in-flight write's result no longer applies here.
      const draftId = this.lineageId
      if (draftId) this.cleared.add(draftId)
      this.lineageId = null
      this.lineageStored = false
      this.committed = 0
      this.failedGeneration = 0
      this.retryDelay = 0
      this.status = 'clean'
      changed()
      if (this.inFlight) await this.inFlight
      if (!this.latest && this.status !== 'clean') {
        this.status = 'clean'
        changed()
      }
      if (draftId && !(await this.tombstoneIfListed(draftId))) await store.discard(draftId)
    }

    /**
     * A key that could be neither removed nor emptied still lists this retired
     * lineage: leave a tombstone, so no later page recreates the draft from it.
     */
    private async tombstoneIfListed(draftId: string): Promise<boolean> {
      if (!emergencyWritten || !emergencyIds.has(draftId)) return false
      tombstoned.add(draftId)
      await store.discard(draftId, {
        kind: this.kind,
        entityType: this.entityType,
        entityId: this.entityId,
        generation: this.lastSeen,
        pageInstanceId: identity.pageInstanceId,
      })
      // Cleared while the tombstone was being written: drop it again.
      releaseTombstones()
      return true
    }

    emergencyEntry(holdBody: boolean): EmergencyEntry {
      const pending = this.latest as Pending
      const committedGeneration = this.lineageStored ? this.committed : 0
      const entry: EmergencyEntry = {
        draftId: this.lineageId as string,
        kind: this.kind,
        entityType: this.entityType,
        entityId: this.entityId,
        generation: pending.generation,
        committedGeneration,
        body: holdBody ? pending.body : null,
      }
      // Always present: it creates an uncommitted lineage, and a forked tail
      // keeps the base this text was written against.
      const claim = identity.current()
      entry.lineage = {
        createdAt: this.lineageCreatedAt,
        owner: { runtimeId: claim ? claim.runtimeId : null, pageInstanceId: identity.pageInstanceId, paneId: this.paneId },
        base: { ...this.base },
        pipeline: this.pipelineState,
      }
      return entry
    }

    dispose(): void {
      this.released = true
      this.clearTimers()
      this.clearRetry()
      if (this.cleanupTimer !== null) scheduler.clear(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }

  function openWriter(input: OpenWriterInput): DraftWriter {
    const writer = new WriterImpl(input)
    // Retiring or disposed: a writer that takes nothing.
    if (frozen || disposed) {
      writer.dispose()
      return writer
    }
    live.add(writer)
    return writer
  }

  /** Draft ids with an adoption in progress on this page. */
  const adopting = new Set<string>()
  /** Adoptions in progress: a retirement settles them before it disposes. */
  const adoptions = new Set<Promise<unknown>>()
  let retiring: Promise<void> | null = null

  async function adopt(
    record: DraftRecord,
    input: Omit<OpenWriterInput, 'kind' | 'entityType' | 'entityId' | 'base'>,
  ): Promise<DraftWriter | null> {
    // One live writer per lineage on this page: a second adoption of the same
    // draft, concurrent or after the first, is refused.
    if (disposed || frozen || adopting.has(record.draftId) || ownerOf(record.draftId) !== null) return null
    // Another page may have marked it after this one started: read the marks again.
    if (!superseded.has(record.draftId)) {
      const mark = readSupersededMark(record.draftId)
      if (mark) {
        superseded.set(mark.draftId, mark.generation)
        // Finish the removal here too: the page that marked it may be gone.
        sweepSuperseded([mark], 0)
      }
    }
    if ((superseded.get(record.draftId) || 0) >= record.generation) return null
    // Typed against an earlier Library (#629): review-only, never continued.
    if (isEarlierLibrary(record.base, pageEpoch)) return null
    adopting.add(record.draftId)
    const adoption = adoptReserved(record, input)
    adoptions.add(adoption)
    try {
      return await adoption
    } finally {
      adopting.delete(record.draftId)
      adoptions.delete(adoption)
    }
  }

  async function adoptReserved(
    record: DraftRecord,
    input: Omit<OpenWriterInput, 'kind' | 'entityType' | 'entityId' | 'base'>,
  ): Promise<DraftWriter | null> {
    const writer = new WriterImpl({
      ...input,
      kind: record.kind,
      entityType: record.entityType,
      entityId: record.entityId,
      base: record.base,
    })
    const claim = identity.current()
    const result = await store.adopt(record.draftId, record.owner.pageInstanceId, {
      runtimeId: claim ? claim.runtimeId : null,
      pageInstanceId: identity.pageInstanceId,
      paneId: input.paneId,
      claimedAt: now(),
    }, record.generation)
    if (result.outcome !== 'ok' || disposed) return null
    writer.adoptRecord(result.record)
    live.add(writer)
    // Claimed while retiring: kept as this page's lineage until the
    // retirement disposes it, but nothing is restored after a sign-out.
    if (frozen) return null
    return writer
  }

  // Before anything can adopt: an earlier page's superseded generations are
  // never restored, and their removal resumes here.
  sweepSuperseded(readSupersededMarks(), 0)

  const registry: WriterRegistry = {
    openWriter,
    adopt,
    ownerOf,
    writers: () => [...live],
    leaveGuardActive: () => guardOn,
    emergencyListenersActive: () => emergencyOn,
    writeEmergencyNow,
    retire() {
      if (retiring) return retiring
      if (disposed) return (retiring = Promise.resolve())
      frozen = true
      retiring = (async () => {
        // An adoption already claiming a lineage finishes first, so its
        // writer is among those finished and disposed below.
        await Promise.all([...adoptions].map((a) => a.catch(() => undefined)))
        try {
          writeEmergencyNow()
        } catch {
          /* whatever was written already stays */
        }
        await Promise.all([...live].map((w) => w.flush().catch(() => undefined)))
        // A write that failed is retried by its writer, guarded meanwhile;
        // the text is only let go once it is in the database.
        if (pendingWriters().length) {
          await new Promise<void>((resolve) => {
            drained = resolve
          })
        }
        drained = null
        registry.dispose()
      })()
      return retiring
    },
    dispose() {
      // Stops timers and listeners. An emergency key already written stays:
      // it may hold the only copy of unsaved text.
      for (const w of live) w.dispose()
      live.clear()
      if (win) {
        win.removeEventListener('beforeunload', onBeforeUnload)
        win.removeEventListener('pagehide', onPageHide)
        win.removeEventListener('pageshow', onPageShow)
      }
      releaseReservation()
      if (doc) {
        doc.removeEventListener('visibilitychange', onVisibility)
        doc.removeEventListener('resume', onResume)
      }
      guardOn = false
      emergencyOn = false
      disposed = true
      identity.setLineageResponder(null)
      if (identity.setContestListener) identity.setContestListener(null)
      // A retirement waiting for the disposed writers' last writes stops waiting.
      if (drained) drained()
    },
  }
  return registry
}

function defaultLocalStorage(): EmergencyStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}
