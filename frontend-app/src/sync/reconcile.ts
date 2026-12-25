/**
 * The one ordering rule every browser sync family uses to merge an
 * acknowledgement (ACK) into what this page already holds.
 *
 * Classic code reaches it as `window.prksSyncReconcile`
 * (`frontend/js/sync-reconcile.js`, built from `reconcile-entry.ts`).
 *
 * The rule (#1425): an ACK may replace a held value only when that value is
 * provably not newer than the ACK.
 *
 * - A value that carries its own revision for the acknowledged target (a
 *   revision projection such as `work-tag-options`) is proven by comparing
 *   revisions: an older ACK is `superseded`; an equal or newer one applies.
 * - A value without a revision (a Work or Folder detail, a list row) is proven
 *   by WHEN it was read, in the order of the durable operation queue (never
 *   a clock, which can step back: #1473). A value whose server read finished
 *   before the operation was created cannot hold any state committed after
 *   that operation, and every revision that could supersede the ACK was
 *   committed after it. Otherwise the ACK is `unproven` for that value: the
 *   caller drops or re-reads it instead of writing the ACK over what may be
 *   newer data.
 * - A value that already shows what the ACK says needs no proof.
 *
 * Pending operations never enter the disposable cache. The acknowledged value
 * is the base, and `overlay` folds the durable queue over it at read time, so a
 * newer pending operation for the same target stays visible after an older ACK
 * lands.
 *
 * Revision semantics are the server ledger's (`docs/local-first-sync.md`):
 * non-negative safe integers, compared numerically. Nothing here changes the
 * sync protocol.
 */

export type Revision = number

export type AckDecision = 'apply' | 'superseded' | 'unproven'

export interface AckEvidence {
  /** The revision the server acknowledged. */
  ackRevision: unknown
  /** The revision this value is known to hold for the acknowledged target, if it carries one. */
  heldRevision?: unknown
  /** Where this value's server read sits in the operation order, if known. */
  observedOrder?: unknown
  /** Where the acknowledged operation sits in the operation order, if known. */
  operationOrder?: unknown
  /** True when the value already shows what the ACK says. */
  agrees?: boolean
}

/** A durable operation as the local queue stores it; only the fields the core reads. */
export interface QueuedOperation {
  op_id?: string
  status?: string
  sequence?: number
  created_at?: string
  depends_on?: readonly string[]
  server_result?: unknown
}

export function isRevision(value: unknown): value is Revision {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
export function compareRevisions(a: Revision, b: Revision): number {
  if (!isRevision(a) || !isRevision(b)) throw new TypeError('revisions are non-negative safe integers')
  return a === b ? 0 : a < b ? -1 : 1
}

/** One key per cached entity; the same encoding `offline-runtime.js` uses. */
export function entityKey(kind: string, id: string): string {
  return String(kind) + '\u0000' + String(id)
}

/**
 * A position in one durable operation queue (`local-store.js`
 * `readWatermark`, `operationOrder`). For a read, `sequence` is the queue's
 * highest sequence when the validated response arrived; for an operation,
 * its own. The other fields fence the comparison: the queue's database
 * (browser scope), the Library epoch, and the device id, which a reset of
 * durable state replaces, so a sequence is never compared across a reset.
 */
export interface ReadOrder {
  scope: string
  epoch: string
  device: string
  sequence: number
}

/** `value` as a ReadOrder, or null when any part is missing or malformed. */
export function orderOf(value: unknown): ReadOrder | null {
  if (value === null || typeof value !== 'object') return null
  const { scope, epoch, device, sequence } = value as Record<string, unknown>
  const text = (v: unknown): v is string => typeof v === 'string' && v !== ''
  if (!text(scope) || !text(epoch) || !text(device) || !isRevision(sequence)) return null
  return { scope, epoch, device, sequence }
}

/** True when a read at `observed` provably predates the operation at `operation`. */
export function readBefore(observed: unknown, operation: unknown): boolean {
  const read = orderOf(observed)
  const op = orderOf(operation)
  return read !== null && op !== null && read.scope === op.scope && read.epoch === op.epoch &&
    read.device === op.device && read.sequence < op.sequence
}

export function decideAck(evidence: AckEvidence): AckDecision {
  if (!isRevision(evidence.ackRevision)) throw new TypeError('an ACK carries a revision')
  if (evidence.heldRevision !== undefined && evidence.heldRevision !== null) {
    if (!isRevision(evidence.heldRevision)) return 'unproven'
    return compareRevisions(evidence.ackRevision, evidence.heldRevision) < 0 ? 'superseded' : 'apply'
  }
  if (evidence.agrees === true) return 'apply'
  return readBefore(evidence.observedOrder, evidence.operationOrder) ? 'apply' : 'unproven'
}

/**
 * What to do with one held value when an ACK arrives.
 *
 * - `superseded`: the held revision is newer; leave everything.
 * - `unchanged`: the value already shows the ACK.
 * - `apply`: write the ACK into the value.
 * - `unproven`: the value may be newer. A disposable cache drops it; a live
 *   owner writes the ACK (so the user's own change does not vanish) and then
 *   re-reads, letting the authoritative read correct it (`adoptFresh`).
 *
 * `heldRevision` may come from a sibling projection (the Tag-options revision
 * for a Work detail): it can prove an ACK superseded but never proves the
 * value itself current, because the value may have been read later.
 */
export type AckPlan = 'superseded' | 'unchanged' | 'apply' | 'unproven'

export function planAck(evidence: AckEvidence): AckPlan {
  if (evidence.heldRevision !== undefined && evidence.heldRevision !== null &&
    decideAck({ ackRevision: evidence.ackRevision, heldRevision: evidence.heldRevision }) === 'superseded') {
    return 'superseded'
  }
  if (evidence.agrees === true) return 'unchanged'
  return decideAck({
    ackRevision: evidence.ackRevision,
    observedOrder: evidence.observedOrder,
    operationOrder: evidence.operationOrder,
  })
}

export interface FreshRead<T> {
  value: T | null
  source: string
}

/**
 * Re-read a live owner's value after an `unproven` ACK and adopt the server's
 * answer, but only while the owner still holds `expected`. Anything that
 * replaced it meanwhile brought its own ordering decision, and a read that
 * started before that change must not undo it. A cached or unavailable answer
 * is not authoritative and is ignored. Resolves true when adopted.
 */
export async function adoptFresh<T>(
  read: () => Promise<FreshRead<T> | null | undefined>,
  current: () => unknown,
  expected: unknown,
  adopt: (value: T) => void,
): Promise<boolean> {
  let fresh: FreshRead<T> | null | undefined
  try {
    fresh = await read()
  } catch {
    return false
  }
  if (!fresh || fresh.source !== 'server' || fresh.value === null || fresh.value === undefined) return false
  if (current() !== expected) return false
  adopt(fresh.value)
  return true
}

function unsettled(op: QueuedOperation): boolean {
  return op.status !== 'acknowledged'
}

/**
 * The operations still to be applied over an acknowledged value, in queue
 * order. `exceptOpId` leaves out the operation whose ACK is being merged.
 */
export function pendingFor<Op extends QueuedOperation>(
  operations: readonly Op[] | null | undefined,
  match: (op: Op) => boolean,
  exceptOpId?: string | null,
): Op[] {
  if (!Array.isArray(operations)) return []
  const rows = operations.filter((op) => !!op && unsettled(op) && op.op_id !== exceptOpId && match(op))
  return rows
    .map((op, index) => ({ op, index }))
    .sort((a, b) => {
      const left = a.op.sequence
      const right = b.op.sequence
      if (Number.isSafeInteger(left) && Number.isSafeInteger(right) && left !== right) {
        return (left as number) - (right as number)
      }
      return a.index - b.index
    })
    .map((row) => row.op)
}

/**
 * Whether a row can still reach the server: unsent or in flight, with every
 * prerequisite succeeded or itself still able to send. A deletion that waits
 * for such rows only is never held by a refused one.
 */
export function canStillSend(
  op: QueuedOperation | null | undefined,
  byId: ReadonlyMap<string, QueuedOperation>,
  seen: ReadonlySet<QueuedOperation> = new Set(),
): boolean {
  if (!op || (op.status !== 'pending' && op.status !== 'syncing') || seen.has(op)) return false
  const path = new Set(seen).add(op)
  return (op.depends_on ?? []).every((id) => {
    const dep = byId.get(id)
    if (dep?.status === 'acknowledged' && !dep.server_result) return true
    return canStillSend(dep, byId, path)
  })
}

/** The acknowledged base with every matching pending operation folded over it, oldest first. */
export function overlay<T, Op extends QueuedOperation>(
  base: T,
  operations: readonly Op[] | null | undefined,
  match: (op: Op) => boolean,
  apply: (value: T, op: Op) => T,
): T {
  return pendingFor(operations, match).reduce((value, op) => apply(value, op), base)
}

/* Where each in-memory value was read. Keyed by object identity, so a value
 * that is copied or replaced loses its proof unless the copier carries it. */
const observations = new WeakMap<object, ReadOrder>()

/** Record that `value` came from a read at `order` (a ReadOrder). */
export function observe<T>(value: T, order: unknown): T {
  const read = orderOf(order)
  if (value !== null && typeof value === 'object' && read !== null) observations.set(value, read)
  return value
}

/** Where `value` was read, or null when this page cannot prove it. */
export function observedOrder(value: unknown): ReadOrder | null {
  if (value === null || typeof value !== 'object') return null
  return observations.get(value) ?? null
}

/**
 * Keep the read order of `from` on `to`. Use it when `to` is `from` with an
 * ACK or local edit applied: the rest of `to` is still only as new as `from`.
 */
export function carryObservation<T>(from: unknown, to: T): T {
  const read = observedOrder(from)
  if (read !== null && to !== null && typeof to === 'object') observations.set(to, read)
  return to
}

/** A live owner's held value (a TabContext entity), as `applyOwnerAck` reaches it. */
export interface OwnerValue<T extends object> {
  get(): T | null
  set(value: T): void
  /** True when `value` already shows the ACK. */
  agrees(value: T): boolean
  /** `value` with the ACK applied; a new object. */
  patch(value: T): T
  /** An authoritative re-read of the whole value. */
  read(): Promise<FreshRead<T> | null | undefined>
  /**
   * The value to adopt from `fresh` while the owner holds `held`. Without it
   * the whole fresh value replaces the held one. An owner whose held value
   * carries more than this family (pending edits of other families, another
   * family's newer ACK) takes only this family's part from the re-read.
   */
  merge?(held: T, fresh: T): T
  /**
   * Called after a re-read replaced the value, to repaint. `own` is the
   * answer this owner's own `read` gave within that re-read, which `fresh`
   * (the newest answer) may be later than.
   */
  adopted?(value: T, fresh: T, own: T): void
  /**
   * Where this owner's unproven ACKs wait for their re-read. Any ACK that
   * replaces the owner's value discards a re-read in flight, so every family
   * writing one value shares a scope, and each write re-reads for all of
   * them. `part` names what this ACK corrects; without it the ACK only
   * retries the others.
   */
  correction?: OwnerCorrection
}

export interface OwnerCorrection {
  /** The owner holding the value (a TabContext). */
  scope: object
  /** The value's identity; corrections for another one are forgotten. */
  entity: string
  /** Families sharing a `read` run it once per re-read. */
  family: string
  part?: string
}

interface Correction<T> {
  family: string
  read: () => Promise<FreshRead<T> | null | undefined>
  merge: (held: T, fresh: T) => T
  adopted?: (value: T, fresh: T, own: T) => void
}

const corrections = new WeakMap<object, { entity: string; parts: Map<string, Correction<object>> }>()

function correctionsOf(key: OwnerCorrection) {
  let held = corrections.get(key.scope)
  if (!held || held.entity !== key.entity) {
    held = { entity: key.entity, parts: new Map() }
    corrections.set(key.scope, held)
  }
  return held
}

/* The latest re-read started for each set of corrections. */
const correcting = new WeakMap<object, number>()
/* Re-reads one set of corrections may start after a write outside the
 * tracker replaced the value under them. */
const CORRECTION_RETRIES = 3

/* One re-read for every waiting correction, each family's read once. The
 * last read is the newest, so it serves them all. A value replaced while the
 * read was in flight is read again, unless a later re-read already covers it:
 * a write outside the tracker (an editor's own base read, a route reload)
 * would otherwise leave the corrections waiting for an ACK that may never
 * come. */
function correct<T extends object>(
  parts: Map<string, Correction<T>>,
  owner: OwnerValue<T>,
  expected: T,
  retries = 0,
): void {
  const run = (correcting.get(parts) ?? 0) + 1
  correcting.set(parts, run)
  /* Each family's answer in THIS re-read: another re-read in flight has its own. */
  const answers = new Map<string, T>()
  const read = async (): Promise<FreshRead<T> | null> => {
    const reads = new Map<string, Correction<T>['read']>()
    parts.forEach((part) => {
      reads.delete(part.family)
      reads.set(part.family, part.read)
    })
    let last: FreshRead<T> | null | undefined = null
    for (const [family, next] of reads) {
      last = await next()
      if (!last || last.source !== 'server' || last.value === null || last.value === undefined) return null
      answers.set(family, last.value)
    }
    return last ?? null
  }
  void read().then((fresh) => {
    if (!fresh) return
    const current = owner.get()
    if (current !== expected) {
      if (current && parts.size && correcting.get(parts) === run && retries < CORRECTION_RETRIES) {
        correct(parts, owner, current, retries + 1)
      }
      return
    }
    const taken = Array.from(parts.values())
    parts.clear()
    const value = carryObservation(fresh.value as T,
      taken.reduce((held, part) => part.merge(held, fresh.value as T), expected))
    owner.set(value)
    taken.forEach((part) => part.adopted?.(value, fresh.value as T, answers.get(part.family) ?? (fresh.value as T)))
  }).catch(() => false)
}

/**
 * Merge one ACK into a live owner's value under the shared rule. The value's
 * read order comes from `observe` (stamped by the offline read path) and is
 * carried onto the patched copy. `evidence.heldRevision` is an optional
 * sibling revision (an editor's Tag-options base). Returns the plan used.
 */
export function applyOwnerAck<T extends object>(
  evidence: Pick<AckEvidence, 'ackRevision' | 'heldRevision' | 'operationOrder'>,
  owner: OwnerValue<T>,
): AckPlan {
  const value = owner.get()
  if (!value) return 'unchanged'
  const plan = planAck({
    ackRevision: evidence.ackRevision,
    heldRevision: evidence.heldRevision,
    operationOrder: evidence.operationOrder,
    agrees: owner.agrees(value),
    observedOrder: observedOrder(value),
  })
  if (plan !== 'apply' && plan !== 'unproven') return plan
  const next = carryObservation(value, owner.patch(value))
  owner.set(next)
  if (owner.correction) {
    const parts = correctionsOf(owner.correction).parts as unknown as Map<string, Correction<T>>
    if (plan === 'unproven' && owner.correction.part !== undefined) {
      parts.set(owner.correction.part, {
        family: owner.correction.family,
        read: owner.read,
        merge: owner.merge ?? ((_held, fresh) => fresh),
        adopted: owner.adopted,
      })
    }
    if (parts.size) correct(parts, owner, next)
  } else if (plan === 'unproven') {
    adoptFresh(owner.read, owner.get, next, (fresh) => {
      // A merged value is stamped with the re-read's order: part of it is
      // that new, so a later ACK must not prove itself against an older one.
      const value = owner.merge ? carryObservation(fresh, owner.merge(next, fresh)) : fresh
      owner.set(value)
      if (owner.adopted) owner.adopted(value, fresh, fresh)
    }).catch(() => false)
  }
  return plan
}


/* ---- Edit-session bases ----
 *
 * An editor's Save is measured against what the form showed when it opened,
 * not against whatever PRKS holds by the time Save is pressed. Re-reading the
 * base at Save hands the server the newest revision, and a draft typed over an
 * older value then silently replaces a change the user never saw. */

/** One field's acknowledged value and the revision it carried. */
export interface FieldBase {
  value: string
  revision: number
  /**
   * This device's own unsent edit the form showed when the base was pinned.
   * Returning to `value` cancels it only while it is still unsent; once it has
   * left the queue the server holds it, and returning is a real change.
   */
  pending?: string
  /** The queued operation the form showed (`pending`, or a read that already holds it); another with the same payload is not it. */
  pendingOp?: string
  /** The acknowledged operation that produced `revision`. */
  ackOp?: string
}

/** Field -> pinned base, or null where the base is not known. */
export type PinnedBase = Record<string, FieldBase | null>

function isFieldBase(value: unknown): value is FieldBase {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<FieldBase>
  return typeof entry.value === 'string' && isRevision(entry.revision)
}

/**
 * Pin each field's base when an editor opens. A field keeps the revision that
 * was read only where that read holds the value the form shows: a read that
 * already holds another value is newer than the form, so the revision the form
 * was shown at is unknown and that field is null. Null when nothing was read.
 *
 * `pending` holds this device's own unsent edit per field (its value and the
 * revision it was measured against). The form shows that value, and the field
 * keeps that revision, so editing it again replaces the unsent edit rather
 * than measuring it against a base the form never showed.
 */
export function pinEditBase(
  shown: Readonly<Record<string, unknown>>,
  read: Readonly<Record<string, unknown>> | null | undefined,
  pending?: Readonly<Record<string, unknown>> | null,
): PinnedBase | null {
  if (!read || typeof read !== 'object') return null
  const pinned: PinnedBase = {}
  for (const field of Object.keys(shown)) {
    const entry = read[field]
    const own = pending ? pending[field] : undefined
    const value = shown[field] == null ? '' : String(shown[field])
    if (!isFieldBase(entry)) {
      pinned[field] = null
    } else if (own !== undefined) {
      // A read that already holds the unsent value has seen it applied (or
      // the same value written): the server is at that read's revision, so
      // the next write is measured from it, never from the older base the
      // edit replaced, which would conflict with this device's own write.
      // Otherwise the read value is the base the edit replaced only when it is
      // at the edit's own revision; a read at any other revision holds a value
      // nobody can pair with that revision, so the base is unknown.
      if (!isFieldBase(own) || own.value !== value) {
        pinned[field] = null
      } else if (own.value === entry.value) {
        pinned[field] = {
          value: entry.value, revision: Math.max(entry.revision, own.revision),
          ...(typeof own.pendingOp === 'string' ? { pendingOp: own.pendingOp } : {}),
        }
      } else {
        pinned[field] = entry.revision === own.revision
          ? {
              value: entry.value, revision: own.revision, pending: own.value,
              ...(typeof own.pendingOp === 'string' ? { pendingOp: own.pendingOp } : {}),
            }
          : null
      }
    } else {
      pinned[field] = entry.value === value ? { value: entry.value, revision: entry.revision } : null
    }
  }
  return pinned
}

/**
 * The entry an edit-base snapshot keeps when a read finishes: a read that
 * started before a newer acknowledgement must not roll the pair back.
 */
export function newerEditBase(held: unknown, read: FieldBase | null): FieldBase | null {
  if (!isFieldBase(held) || !isFieldBase(read)) return read
  if (held.revision > read.revision) return held
  /* One write produces a revision, so its stamp holds for any text read at it. */
  if (held.revision === read.revision && typeof held.ackOp === 'string') return { ...read, ackOp: held.ackOp }
  return read
}

/**
 * The cached edit-base snapshot of record `id` after a read. `read` maps each
 * group (`fields`, and `lists` on an Argument) to the pair read per name, or
 * null where the read holds none. A null keeps the held pair. A name the read
 * does not list is dropped.
 */
export function editBaseAfterRead(
  held: unknown,
  idKey: string,
  id: string,
  read: Readonly<Record<string, Readonly<Record<string, FieldBase | null>>>>,
): Record<string, unknown> {
  const own = !!held && typeof held === 'object' && (held as Record<string, unknown>)[idKey] === id
  const next: Record<string, unknown> = { [idKey]: id }
  for (const [group, entries] of Object.entries(read)) {
    const keptGroup = own ? (held as Record<string, unknown>)[group] : undefined
    const kept = keptGroup && typeof keptGroup === 'object' ? (keptGroup as Record<string, unknown>) : {}
    const out: Record<string, unknown> = {}
    for (const [name, entry] of Object.entries(entries)) {
      out[name] = entry ? newerEditBase(kept[name], entry) : kept[name] === undefined ? null : kept[name]
    }
    next[group] = out
  }
  return next
}

/** A Playlist's order and its revision, read as one pair. */
export interface OrderBase {
  work_ids: readonly string[]
  revision: number
}

/** The cached order base of Playlist `id` after a read: a newer held pair stays. */
export function orderBaseAfterRead(
  held: unknown,
  id: string,
  read: OrderBase,
): { playlist_id: string; work_ids: string[]; revision: number } {
  if (held && typeof held === 'object') {
    const pair = held as { playlist_id?: unknown; work_ids?: unknown; revision?: unknown }
    if (pair.playlist_id === id && Array.isArray(pair.work_ids) && isRevision(pair.revision) &&
      pair.revision > read.revision) {
      return { playlist_id: id, work_ids: pair.work_ids.map(String), revision: pair.revision }
    }
  }
  return { playlist_id: id, work_ids: read.work_ids.slice(), revision: read.revision }
}

/**
 * An edit base, read as one value/revision pair, after this device's own
 * write of that field is acknowledged. `undefined` keeps the entry: it is
 * past the ACK. An unstamped entry at the ACK revision comes back as it is,
 * for the caller to stamp. The write's value at the ACK revision replaces an entry the
 * write was measured against. Any other entry is null: a revision between the
 * two holds a value nobody here has read.
 */
export function acknowledgeEditBase(
  entry: unknown,
  write: { value: string; baseRevision: unknown; ackRevision: number },
): FieldBase | null | undefined {
  if (!isFieldBase(entry)) return null
  if (entry.revision > write.ackRevision) return undefined
  /* A no-op write is acknowledged at the revision an earlier write produced: that write keeps the stamp. */
  if (entry.revision === write.ackRevision) {
    return typeof entry.ackOp === 'string' ? undefined : { value: entry.value, revision: entry.revision }
  }
  return entry.revision === write.baseRevision ? { value: write.value, revision: write.ackRevision } : null
}

/** What a Save sends: the changed fields, their pinned bases, and any changed field whose base is unknown. */
export interface PinnedEdits {
  changes: Record<string, string>
  base: Record<string, FieldBase>
  unknown: string[]
}

/** One operation this edit session queued for a field. */
export interface QueuedFieldWrite {
  op_id: string
  base_revision: number
  payload: { field: string; value: string }
}

/**
 * The pin after this session saved `changes` and queued `writes`. Each written
 * field now shows its queued value as this session's own unsent edit, so the
 * next Save of the same session replaces it instead of refusing it as another
 * session's. A change that queued nothing returned the field to its base.
 */
export function advanceEditBase(
  pinned: PinnedBase,
  changes: Readonly<Record<string, string>>,
  writes: readonly QueuedFieldWrite[],
): PinnedBase {
  const next: PinnedBase = { ...pinned }
  for (const field of Object.keys(changes)) {
    const entry = pinned[field]
    const write = writes.find((w) => w.payload.field === field)
    if (!isFieldBase(entry)) {
      next[field] = null
    } else if (!write) {
      next[field] = changes[field] === entry.value ? { value: entry.value, revision: entry.revision } : null
    } else {
      // A write measured against the acknowledged shown edit is based on that edit's value.
      const value = write.base_revision === entry.revision ? entry.value
        : typeof entry.pending === 'string' ? entry.pending : null
      next[field] = value === null || !isRevision(write.base_revision)
        ? null
        : {
            value, revision: write.base_revision, pendingOp: write.op_id,
            ...(write.payload.value === value ? {} : { pending: write.payload.value }),
          }
    }
  }
  return next
}

export interface OwnFieldAck {
  op_id: string
  entity_id: string
  server_revision: Revision
  value: string
}

/** The acknowledged field write a sync event carries, local or relayed from another tab. */
export function fieldAckOf(event: unknown, operation: string): OwnFieldAck | null {
  const raw = event as { relayed?: unknown; acknowledged?: { server_revision?: unknown }; op?: unknown } | null
  const ev = (raw && raw.relayed ? raw.relayed : raw) as typeof raw
  const op = ev && (ev.op as { op_id?: unknown; operation?: unknown; entity_id?: unknown; payload?: { value?: unknown } } | undefined)
  if (!ev || !ev.acknowledged || !op || op.operation !== operation || typeof op.op_id !== 'string') return null
  const revision = ev.acknowledged.server_revision
  if (!isRevision(revision)) return null
  return {
    op_id: op.op_id,
    entity_id: String(op.entity_id ?? ''),
    server_revision: revision,
    value: String(op.payload?.value ?? ''),
  }
}

/**
 * The unsent edits the form shows but the pin could not pair with the read, by field.
 * The server may store an edit in another spelling, so a read that already
 * holds it can differ from the queued value. Its ACK settles the field.
 */
export function awaitedEditOps(
  shown: Readonly<Record<string, unknown>>,
  pinned: PinnedBase,
  pending: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of Object.keys(pinned)) {
    if (pinned[field]) continue
    const own = pending ? (pending[field] as { value?: unknown; pendingOp?: unknown } | undefined) : undefined
    const value = shown[field] == null ? '' : String(shown[field])
    if (own && own.value === value && typeof own.pendingOp === 'string') out[field] = own.pendingOp
  }
  return out
}

/**
 * The pin once the server acknowledged this session's own unsent edits: each
 * is the server's value at its acknowledged revision. Only an operation id the
 * pin holds, or one `awaiting` names for a field, is taken, so a newer
 * revision from anyone else never is.
 */
export function settleEditBase(
  pinned: PinnedBase,
  acks: Iterable<OwnFieldAck>,
  awaiting?: Readonly<Record<string, string>> | null,
): PinnedBase {
  const byOp = new Map<string, OwnFieldAck>()
  for (const ack of acks) byOp.set(ack.op_id, ack)
  let next: PinnedBase | null = null
  for (const field of Object.keys(pinned)) {
    const entry = pinned[field]
    const opId = isFieldBase(entry) ? entry.pendingOp : entry ? undefined : awaiting?.[field]
    const ack = typeof opId === 'string' ? byOp.get(opId) : undefined
    if (!ack) continue
    next = next || { ...pinned }
    next[field] = { value: ack.value, revision: ack.server_revision }
  }
  return next || pinned
}

/**
 * The fields this session changed, each measured against its pinned base. A
 * changed field whose base is unknown is listed in `unknown` and must not be
 * sent: the caller tells the user it changed elsewhere and keeps the draft.
 */
export function pinnedEdits(
  shown: Readonly<Record<string, unknown>>,
  draft: Readonly<Record<string, unknown>>,
  pinned: PinnedBase,
): PinnedEdits {
  const changes: Record<string, string> = {}
  const base: Record<string, FieldBase> = {}
  const unknown: string[] = []
  for (const field of Object.keys(shown)) {
    const entry = pinned[field]
    if (entry) base[field] = entry
    if (!Object.prototype.hasOwnProperty.call(draft, field)) continue
    const desired = draft[field] == null ? '' : String(draft[field])
    const was = shown[field] == null ? '' : String(shown[field])
    if (desired === was) continue
    changes[field] = desired
    if (!entry) unknown.push(field)
  }
  return { changes, base, unknown }
}

/* ---- PDF annotations ------------------------------------------------------
 * One acknowledged annotation patches a set that holds the annotation bodies
 * (`items`), each live annotation's revision (`annotations`) and each deleted
 * one's last revision (`known_absent`). The offline cache and a mounted PDF
 * runtime hold the same set and apply the same rules. */

const ANNOTATION_ID_KEYS = ['id', 'uuid', 'annotationId', '_id', 'annotation_id', 'ID'] as const

export interface AnnotationRevisionRow {
  annotation_id: string
  revision: Revision
}

export interface AnnotationSet {
  items: unknown[]
  annotations: AnnotationRevisionRow[]
  known_absent: Record<string, unknown>
}

/** A held set as stored: rows and tombstones are checked as they are read. */
export interface HeldAnnotationSet {
  items: readonly unknown[]
  annotations: readonly unknown[]
  known_absent?: unknown
}

export interface AnnotationAck {
  annotation_id: unknown
  server_revision: unknown
  present?: unknown
  annotation?: unknown
  changed?: unknown
  canonical_annotation_set_revision?: unknown
}

/** What a set holds for one annotation: its row's revision, or its deletion tombstone. */
export interface HeldAnnotation {
  revision: Revision
  present: boolean
}

/** The id an annotation body carries under any of the keys a reader writes. */
export function annotationItemId(item: unknown): string {
  if (!item || typeof item !== 'object') return ''
  const record = item as Record<string, unknown>
  for (const key of ANNOTATION_ID_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    const value = record[key]
    if (value == null || typeof value === 'boolean' || typeof value === 'object') continue
    const text = String(value).trim()
    if (text) return text
  }
  return ''
}

export function annotationAckPresent(ack: AnnotationAck): boolean {
  return ack.present !== false && !!ack.annotation
}

function revisionRow(row: unknown): AnnotationRevisionRow | null {
  if (!row || typeof row !== 'object') return null
  const { annotation_id: id, revision } = row as Record<string, unknown>
  return id != null && isRevision(revision) ? { annotation_id: String(id), revision } : null
}

/** A null-prototype copy of the own keys, so an annotation id such as `__proto__` is an ordinary key. */
function tombstones(value: unknown): Record<string, unknown> {
  const map: Record<string, unknown> = Object.create(null)
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [id, revision] of Object.entries(value)) map[id] = revision
  }
  return map
}

export function heldAnnotation(
  set: { annotations?: unknown; known_absent?: unknown } | null | undefined,
  annotationId: string,
): HeldAnnotation | null {
  if (!set) return null
  const rows: readonly unknown[] = Array.isArray(set.annotations) ? set.annotations : []
  for (const each of rows) {
    const row = revisionRow(each)
    if (row && row.annotation_id === annotationId) return { revision: row.revision, present: true }
  }
  const absent = tombstones(set.known_absent)[annotationId]
  return isRevision(absent) ? { revision: absent, present: false } : null
}

/**
 * An ACK older than what the holder has for its annotation. A lower revision
 * is older. At one revision an absent ACK is older than a present row: a
 * delete always advances the revision, so the only absent-then-present pair
 * at one revision is a convergent delete of a never-created id followed by
 * its creation.
 */
export function annotationAckSuperseded(held: HeldAnnotation | null, ack: AnnotationAck): boolean {
  if (!held || !isRevision(ack.server_revision)) return false
  if (decideAck({ ackRevision: ack.server_revision, heldRevision: held.revision }) === 'superseded') return true
  return ack.server_revision === held.revision && held.present && !annotationAckPresent(ack)
}

/** `set` with the acknowledged annotation's body, revision row and tombstone replaced. */
export function applyAnnotationAck(set: HeldAnnotationSet, ack: AnnotationAck): AnnotationSet {
  const id = String(ack.annotation_id)
  const present = annotationAckPresent(ack)
  const items = set.items.filter((item) => !item || typeof item !== 'object' || annotationItemId(item) !== id)
  const annotations = set.annotations
    .map(revisionRow)
    .filter((row): row is AnnotationRevisionRow => row !== null && row.annotation_id !== id)
  const knownAbsent = tombstones(set.known_absent)
  if (present) {
    items.push(ack.annotation)
    annotations.push({ annotation_id: id, revision: ack.server_revision as Revision })
    delete knownAbsent[id]
  } else if (isRevision(ack.server_revision)) {
    knownAbsent[id] = ack.server_revision
  }
  annotations.sort((a, b) => String(a.annotation_id).localeCompare(String(b.annotation_id)))
  return { items, annotations, known_absent: knownAbsent }
}

/**
 * The annotation set revision a holder may claim after one ACK. An ACK patches
 * one annotation, so it moves the set revision only when it holds the next
 * set change (held + 1) and changed something. A gap means another device
 * changed an annotation the holder does not have yet: the held revision stays
 * until a full snapshot closes the gap.
 */
export function annotationSetAfterAck(held: unknown, ack: AnnotationAck): Revision | null {
  const next = ack.canonical_annotation_set_revision
  const prev = isRevision(held) ? held : null
  if (!isRevision(next)) return prev
  if (prev === null || next === prev || (ack.changed === true && next === prev + 1)) return next
  return prev
}
