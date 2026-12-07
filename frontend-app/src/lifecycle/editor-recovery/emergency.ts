/**
 * Unload emergency entry: one synchronous localStorage key per page load
 * (`prks.editorRecovery.emergency.v1.<pageInstanceId>`), written at
 * `visibilitychange:hidden` / `pagehide` only while a writer is pending.
 *
 * The plan decides which pending bodies the entry may hold: each at most
 * 256 Ki chars and all of a page together at most 1 Mi chars, smallest first.
 * A pending writer outside the plan has the leave guard armed instead.
 *
 * Startup merges entries of pages that are no longer alive into IndexedDB and
 * removes a key only after every entry in it was handled.
 */

import { forkedDraftId, type RecoveryStore, type EmergencyOutcome } from './store'
import {
  EMERGENCY_BODY_CHARS,
  reservationRuntimeOf,
  EMERGENCY_PAGE_CHARS,
  EMERGENCY_VERSION,
  isDraftKind,
  type EmergencyEntry,
  type EmergencyPayload,
  type RecoveryNames,
} from './schema'

export type EmergencyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

/** Indexes of the bodies the emergency entry holds, chosen smallest first within the budget. */
export function planEmergency(lengths: readonly number[]): Set<number> {
  const order = lengths.map((length, index) => ({ length, index })).sort((a, b) => a.length - b.length || a.index - b.index)
  const held = new Set<number>()
  let total = 0
  for (const item of order) {
    if (item.length > EMERGENCY_BODY_CHARS) continue
    if (total + item.length > EMERGENCY_PAGE_CHARS) continue
    total += item.length
    held.add(item.index)
  }
  return held
}

export type EmergencyWriteResult = 'written' | 'written-without-bodies' | 'failed'

/** Synchronous write. On failure retries once with every body null, then gives up. */
const SHORT_ESCAPE = /["\\\b\f\n\r\t]/g
const UNICODE_ESCAPE = /[\u0000-\u0007\u000b\u000e-\u001f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

/**
 * Chars JSON.stringify adds to `text` beyond its length: one for each `"`,
 * `\\` and short escape (`\n`, `\t`, ...), five for each other control char or
 * lone surrogate (`\u00XX`). Exact, so capacity checks never undercount.
 */
export function jsonEscapeExtra(text: string): number {
  const short = text.match(SHORT_ESCAPE)
  const long = text.match(UNICODE_ESCAPE)
  return (short ? short.length : 0) + (long ? long.length * 5 : 0)
}

export function writeEmergency(storage: EmergencyStorage, key: string, payload: EmergencyPayload): EmergencyWriteResult {
  try {
    storage.setItem(key, JSON.stringify(payload))
    return 'written'
  } catch {
    /* quota or blocked storage */
  }
  try {
    const stripped: EmergencyPayload = { ...payload, entries: payload.entries.map((entry) => ({ ...entry, body: null })) }
    storage.setItem(key, JSON.stringify(stripped))
    return 'written-without-bodies'
  } catch {
    return 'failed'
  }
}

export interface StoredEmergency {
  key: string
  pageInstanceId: string
  /** null when unreadable or written by a newer schema; such keys are never removed here. */
  payload: EmergencyPayload | null
  /** The stored text the payload was parsed from; a merge re-checks it before every step. */
  raw: string | null
  /** The key was listed but reading it threw: whatever it holds is unknown, not absent. */
  readFailed?: boolean
}

function isEntry(value: unknown): value is EmergencyEntry {
  if (!value || typeof value !== 'object') return false
  const e = value as Partial<EmergencyEntry>
  return (
    typeof e.draftId === 'string' &&
    isDraftKind(e.kind) &&
    typeof e.entityId === 'string' &&
    typeof e.generation === 'number' &&
    typeof e.committedGeneration === 'number' &&
    (e.body === null || typeof e.body === 'string') &&
    (e.committedGeneration !== 0 || !!e.lineage)
  )
}

function parsePayload(raw: string | null, pageInstanceId: string): EmergencyPayload | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<EmergencyPayload>
    if (!value || value.v !== EMERGENCY_VERSION || value.pageInstanceId !== pageInstanceId) return null
    if (!Array.isArray(value.entries) || !value.entries.every(isEntry)) return null
    return value as EmergencyPayload
  } catch {
    return null
  }
}

/**
 * Whether a key this code cannot parse may still hold text a later read or a
 * newer bundle recovers: its read failed, it is an envelope of a newer
 * schema, or its only unreadable entries are of a draft kind this bundle does
 * not know. A malformed, older or mismatched key holds nothing any bundle can
 * merge; it names no entity, and it is left in place untouched.
 */
export function mayHoldUnreadable(stored: StoredEmergency): boolean {
  if (stored.payload) return false
  if (stored.readFailed) return true
  if (stored.raw === null) return false
  try {
    const value = JSON.parse(stored.raw) as { v?: unknown; pageInstanceId?: unknown; entries?: unknown } | null
    if (!value || typeof value !== 'object' || typeof value.v !== 'number') return false
    if (value.v > EMERGENCY_VERSION) return true
    // The envelope version stays when a newer bundle adds a draft kind: an entry of a kind this
    // bundle does not know is that bundle's to merge, as an unknown record kind is its to read.
    return value.v === EMERGENCY_VERSION && value.pageInstanceId === stored.pageInstanceId &&
      Array.isArray(value.entries) && value.entries.every((entry: unknown) => isEntry(entry) ||
        (!!entry && typeof entry === 'object' && typeof (entry as { kind?: unknown }).kind === 'string' &&
          !isDraftKind((entry as { kind: unknown }).kind)))
  } catch {
    return false
  }
}

/** Blocked storage can throw on enumeration or reads: that leaves the emergency layer empty, never failing startup. */
export function readEmergencyKeys(storage: EmergencyStorage, names: RecoveryNames): StoredEmergency[] {
  const prefix = names.emergencyPrefix
  const keys: string[] = []
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key && key.startsWith(prefix)) keys.push(key)
    }
  } catch {
    return []
  }
  return keys.map((key) => {
    const pageInstanceId = key.slice(prefix.length)
    let raw: string | null = null
    let readFailed = false
    try {
      raw = storage.getItem(key)
    } catch {
      /* unreadable now: kept for a later page */
      readFailed = true
    }
    return { key, pageInstanceId, payload: parsePayload(raw, pageInstanceId), raw, readFailed }
  })
}

export interface MergeEnv {
  storage: EmergencyStorage
  /** The scope whose emergency keys are merged; another scope's are never read. */
  names: RecoveryNames
  store: Pick<RecoveryStore, 'applyEmergencyEntry'> & Partial<Pick<RecoveryStore, 'clearTombstone'>>
  /** This page; its own key is never merged. */
  pageInstanceId: string
  isPageAlive(pageInstanceId: string): Promise<boolean | null>
  /** A snapshot of which pages hold their page lock; null when Web Locks cannot be read. */
  pageLocks?(): Promise<((pageInstanceId: string) => boolean) | null>
  /**
   * Startup (false): a page whose liveness cannot be established (null) is
   * treated as dead, since such a key is almost always a previous load's.
   * Re-scan (true): a running page also reads keys of tabs that started after
   * it and are still open, so only a definite `false` from a page that had
   * settled its claim (and so held its page lock) counts as dead.
   */
  definiteOnly?: boolean
  /**
   * Positive record that a page ran its final `pagehide`. On a re-scan it
   * stands in for a definite answer, settled claim or not, so a tab that
   * closed during its claim is merged unless it still answers as alive.
   */
  wasPageClosed?(pageInstanceId: string): boolean
}

export interface MergeReport {
  key: string
  outcomes: EmergencyOutcome[]
  removed: boolean
}

function readRaw(storage: EmergencyStorage, key: string): string | null | undefined {
  try {
    return storage.getItem(key)
  } catch {
    return undefined
  }
}

async function mergeable(env: MergeEnv, stored: StoredEmergency): Promise<boolean> {
  if (stored.pageInstanceId === env.pageInstanceId || !stored.payload) return false
  const closed = env.definiteOnly && env.wasPageClosed ? env.wasPageClosed(stored.pageInstanceId) : false
  if (env.definiteOnly && !closed && stored.payload.runtimeId === null) return false
  const alive = await env.isPageAlive(stored.pageInstanceId)
  return env.definiteOnly && !closed ? alive === false : alive !== true
}

/**
 * Applies one key's entries, re-reading the key before each step: if its page
 * rewrote it since the snapshot, the rest waits for a later scan and the key
 * is kept, so a stale snapshot never recreates a draft or removes newer entries.
 */
async function mergeKey(env: MergeEnv, stored: StoredEmergency, payload: EmergencyPayload): Promise<MergeReport> {
  const outcomes: EmergencyOutcome[] = []
  /** Records that may carry a tombstone or mark for this key. */
  const sourced: string[] = []
  let complete = true
  for (const entry of payload.entries) {
    if (readRaw(env.storage, stored.key) !== stored.raw) {
      complete = false
      break
    }
    try {
      const outcome = await env.store.applyEmergencyEntry(payload, entry)
      outcomes.push(outcome)
      if (outcome === 'deferred') complete = false
      // An earlier, incomplete merge of this key may have left either one.
      sourced.push(entry.draftId, forkedDraftId(entry.draftId, entry.generation))
    } catch {
      complete = false
    }
  }
  if (complete && readRaw(env.storage, stored.key) !== stored.raw) complete = false
  if (complete) {
    try {
      env.storage.removeItem(stored.key)
    } catch {
      complete = false
    }
  }
  // The key is gone, so neither the tombstones that answered it nor the marks
  // that would leave one are needed. A key kept for a later scan keeps both.
  if (complete && env.store.clearTombstone) {
    for (const draftId of sourced) {
      try {
        await env.store.clearTombstone(draftId, stored.pageInstanceId)
      } catch {
        /* a leftover tombstone only suppresses; it is never a candidate */
      }
    }
  }
  return { key: stored.key, outcomes, removed: complete }
}

export async function mergeEmergencyEntries(env: MergeEnv): Promise<MergeReport[]> {
  const keys = readEmergencyKeys(env.storage, env.names)
  const reports: MergeReport[] = []
  const locks = env.pageLocks ? await env.pageLocks() : null
  if (!locks) {
    // Only a fresh ping can tell a busy page from a dead one, so ask each page right before its merge.
    for (const stored of keys) {
      if (await mergeable(env, stored)) reports.push(await mergeKey(env, stored, stored.payload as EmergencyPayload))
    }
    return reports
  }
  // A liveness check may wait out an unanswered ping, so the checks overlap;
  // a fresh check right before each merge catches a page that came alive since.
  const verdicts = await Promise.all(keys.map((stored) => mergeable(env, stored)))
  for (const [i, stored] of keys.entries()) {
    if (!verdicts[i]) continue
    const held = await env.pageLocks!()
    if (held ? held(stored.pageInstanceId) : !(await mergeable(env, stored))) continue
    reports.push(await mergeKey(env, stored, stored.payload as EmergencyPayload))
  }
  return reports
}

/**
 * Removes the quota reservations of pages that are proven gone: held Web
 * Locks no longer list the page lock, or this page verifiably claimed the
 * runtime the reservation is tagged with (a reload or crash restore in that
 * tab), which a live page would still hold. A missed BroadcastChannel answer
 * alone never removes one, because a frozen or busy page misses it while its
 * writer still counts the reservation as held; and a writer coming back from
 * hidden or frozen writes its reservation again. A reservation holds only
 * filler, never text, so removing it loses nothing.
 */
export async function releaseDeadReservations(env: {
  storage: EmergencyStorage
  names: RecoveryNames
  pageInstanceId: string
  isPageGone(pageInstanceId: string): Promise<boolean>
  /** This page's runtime id when its claim was verified (lock or channel); else null. */
  verifiedRuntimeId?: string | null
}): Promise<string[]> {
  const keys: string[] = []
  try {
    for (let i = 0; i < env.storage.length; i++) {
      const key = env.storage.key(i)
      if (key && key.startsWith(env.names.reservationPrefix)) keys.push(key)
    }
  } catch {
    return []
  }
  const removed: string[] = []
  for (const key of keys) {
    const pageInstanceId = key.slice(env.names.reservationPrefix.length)
    if (pageInstanceId === env.pageInstanceId) continue
    if (!(await env.isPageGone(pageInstanceId)) && !claimedRuntimeOf(env, key)) continue
    try {
      env.storage.removeItem(key)
      removed.push(key)
    } catch {
      /* kept for a later page */
    }
  }
  return removed
}

function claimedRuntimeOf(env: { storage: EmergencyStorage; verifiedRuntimeId?: string | null }, key: string): boolean {
  if (!env.verifiedRuntimeId) return false
  try {
    const value = env.storage.getItem(key)
    return value !== null && reservationRuntimeOf(value) === env.verifiedRuntimeId
  } catch {
    return false
  }
}
