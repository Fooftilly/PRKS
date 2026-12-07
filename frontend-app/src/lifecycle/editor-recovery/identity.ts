/**
 * Page and runtime identity for editor recovery.
 *
 * `pageInstanceId` is minted fresh on every load and is never read from or
 * written to sessionStorage. It owns lineage writes and keys the emergency
 * entry, so duplicated tabs can never collide on either.
 *
 * `runtimeId` names one browser tab across reloads. Its candidate comes from
 * sessionStorage, which `window.open` and Duplicate tab copy, so the page
 * claims it before use:
 * - with Web Locks, by holding `prks-editor-recovery-runtime:<id>` (ifAvailable);
 * - without them (LAN/HTTP), over BroadcastChannel: `claim` and a 250 ms
 *   window; a holder answers `taken`; two simultaneous claimants keep the
 *   lower `pageInstanceId`;
 * - with neither, the candidate is used `unverified`.
 * A loser mints a new candidate and claims again. A page reads as alive
 * while it holds its page lock or answers a channel ping.
 *
 * A missed ping never proves a page is gone. What does: a page lock no
 * longer held, or the page's own record of its final `pagehide` in
 * localStorage (`wasPageClosed`), which every tab of the origin can read.
 */

import {
  CLAIM_WAIT_MS,
  CLOSED_PAGES_KEPT,
  CLOSED_PAGES_LOCAL_KEPT,
  mintId,
  type RandomSource,
  type RecoveryNames,
} from './schema'

export interface LockManagerLike {
  request(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => unknown): Promise<unknown>
  query?(): Promise<{ held?: Array<{ name?: string }> }>
}

export interface ChannelLike {
  postMessage(message: unknown): void
  close(): void
  onmessage: ((event: { data: unknown }) => void) | null
}

export interface PageEventTarget {
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
}

/** Pruning old close records needs the enumerating calls; without them records are only added. */
export type ClosedPageStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem' | 'key' | 'length'>>

export interface IdentityEnv {
  /** The scope's session keys, page records, channel and locks. Required. */
  names: RecoveryNames
  sessionStorage?: Pick<Storage, 'getItem' | 'setItem'> | null
  /** Where a final `pagehide` is recorded for every tab to read; the global localStorage by default. */
  localStorage?: ClosedPageStorage | null
  /** Where `pagehide` / `pageshow` fire; the global window by default. */
  window?: PageEventTarget | null
  locks?: LockManagerLike | null
  createChannel?: ((name: string) => ChannelLike) | null
  random?: RandomSource
  setTimeout?: (fn: () => void, ms: number) => unknown
  claimWaitMs?: number
}

export type ClaimVerification = 'lock' | 'channel' | 'unverified'

export interface RuntimeClaim {
  runtimeId: string
  verified: ClaimVerification
}

export interface PageIdentity {
  readonly pageInstanceId: string
  /** The browser scope this page's recovery storage belongs to. */
  readonly names: RecoveryNames
  /** Claims the runtime id once; later calls return the same promise. */
  claim(): Promise<RuntimeClaim>
  /** The settled claim, or null while it is still being arbitrated. */
  current(): RuntimeClaim | null
  /** true/false when established; null when liveness cannot be established. */
  isPageAlive(pageInstanceId: string): Promise<boolean | null>
  /**
   * true only when held Web Locks prove the page is gone. A missed
   * BroadcastChannel answer is never proof: a frozen or busy page misses it.
   */
  isPageGone(pageInstanceId: string): Promise<boolean>
  /** A snapshot of which pages hold their page lock; null when Web Locks cannot be read. */
  pageLocks(): Promise<((pageInstanceId: string) => boolean) | null>
  isRuntimeAlive(runtimeId: string): Promise<boolean | null>
  /**
   * Positive evidence that a page was an earlier load of this tab and has
   * closed: it ran `pagehide` and recorded itself in this tab's sessionStorage.
   */
  wasClosedInThisTab(pageInstanceId: string): boolean
  /**
   * Positive evidence that a page of any tab is gone: it ran a final
   * `pagehide` (not into the back/forward cache) and recorded it in
   * localStorage. A crashed or discarded page has no record.
   */
  wasPageClosed(pageInstanceId: string): boolean
  /** Does another page report a live writer for this lineage? */
  isLineageLiveElsewhere(draftId: string): Promise<boolean | null>
  /** Answers other pages' `lineage?` queries; the writer registry installs it. */
  setLineageResponder(responder: ((draftId: string) => boolean) | null): void
  /**
   * Called when this page's reservation may be gone: another page claimed
   * this page's settled runtime id, or announced that it removed this page's
   * reservation. The writer registry writes it again. A notice sent after the
   * removal arrives after it, however late this page processes its messages.
   */
  setContestListener(listener: (() => void) | null): void
  /** Tells a page that its reservation was removed, so a live one writes it again. */
  announceReservationRemoved(pageInstanceId: string): void
  dispose(): void
}

type Message =
  | { t: 'claim'; rid: string; from: string }
  | { t: 'taken'; rid: string; to: string }
  | { t: 'runtime?'; rid: string; q: string }
  | { t: 'runtime!'; rid: string; q: string }
  | { t: 'page?'; page: string; q: string }
  | { t: 'page!'; page: string; q: string }
  | { t: 'lineage?'; draftId: string; q: string }
  | { t: 'lineage!'; draftId: string; q: string }
  | { t: 'unreserved'; page: string }

const MAX_CLAIM_ROUNDS = 8

function defaultChannel(): ((name: string) => ChannelLike) | null {
  if (typeof BroadcastChannel === 'undefined') return null
  return (name) => new BroadcastChannel(name) as unknown as ChannelLike
}

function defaultLocks(): LockManagerLike | null {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManagerLike }) : null
  return nav && nav.locks ? nav.locks : null
}

function defaultSession(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null
  } catch {
    return null
  }
}

function defaultLocal(): ClosedPageStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function readIdList(storage: Pick<Storage, 'getItem'> | null, key: string): string[] {
  try {
    const raw = storage ? storage.getItem(key) : null
    const list: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function createPageIdentity(env: IdentityEnv): PageIdentity {
  const names = env.names
  if (!names) throw new Error('recovery storage needs a signed-in scope')
  const random = env.random || globalThis.crypto
  const session = env.sessionStorage === undefined ? defaultSession() : env.sessionStorage
  const local = env.localStorage === undefined ? defaultLocal() : env.localStorage
  const locks = env.locks === undefined ? defaultLocks() : env.locks
  const makeChannel = env.createChannel === undefined ? defaultChannel() : env.createChannel
  const later = env.setTimeout || ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const waitMs = env.claimWaitMs ?? CLAIM_WAIT_MS
  const pageInstanceId = mintId('p', random)
  const pageEvents = env.window === undefined ? (typeof window !== 'undefined' ? window : null) : env.window

  let channel: ChannelLike | null = null
  try {
    channel = makeChannel ? makeChannel(names.channel) : null
  } catch {
    channel = null
  }

  const releases: Array<() => void> = []
  let disposed = false
  let settled: RuntimeClaim | null = null
  let claimPromise: Promise<RuntimeClaim> | null = null
  let pending: { rid: string; lost: boolean } | null = null
  let lineageResponder: ((draftId: string) => boolean) | null = null
  let contestListener: (() => void) | null = null
  const answers = new Map<string, () => void>()

  function post(message: Message): void {
    if (!channel || disposed) return
    try {
      channel.postMessage(message)
    } catch {
      /* a closed channel answers nothing */
    }
  }

  function onClaim(m: { rid: string; from: string }): void {
    if (m.from === pageInstanceId) return
    if (settled && settled.runtimeId === m.rid) {
      post({ t: 'taken', rid: m.rid, to: m.from })
      if (contestListener) contestListener()
      return
    }
    if (!pending || pending.rid !== m.rid) return
    // Simultaneous claim: the lower pageInstanceId keeps the id.
    if (m.from < pageInstanceId) pending.lost = true
    else post({ t: 'taken', rid: m.rid, to: m.from })
  }

  function onTaken(m: { rid: string; to: string }): void {
    if (m.to !== pageInstanceId) return
    if (pending && pending.rid === m.rid) {
      pending.lost = true
      return
    }
    // A holder that was busy or frozen through the claim window answered
    // late: another live page has this id, so it no longer proves anything.
    if (settled && settled.runtimeId === m.rid && settled.verified === 'channel') {
      settled = { runtimeId: m.rid, verified: 'unverified' }
    }
  }

  function onAnswer(m: { q: string }): void {
    const resolve = answers.get(m.q)
    if (resolve) resolve()
  }

  const handlers: { [K in Message['t']]: (m: Extract<Message, { t: K }>) => void } = {
    claim: onClaim,
    taken: onTaken,
    'runtime?': (m) => {
      if (settled && settled.runtimeId === m.rid) post({ t: 'runtime!', rid: m.rid, q: m.q })
    },
    'page?': (m) => {
      if (m.page === pageInstanceId) post({ t: 'page!', page: m.page, q: m.q })
    },
    'lineage?': (m) => {
      if (lineageResponder && lineageResponder(m.draftId)) post({ t: 'lineage!', draftId: m.draftId, q: m.q })
    },
    unreserved: (m) => {
      if (m.page === pageInstanceId && contestListener) contestListener()
    },
    'runtime!': onAnswer,
    'page!': onAnswer,
    'lineage!': onAnswer,
  }

  if (channel) {
    channel.onmessage = (event) => {
      const m = event && (event.data as Message)
      if (!m || typeof m !== 'object' || disposed) return
      const handle = Object.prototype.hasOwnProperty.call(handlers, m.t) ? handlers[m.t] : null
      if (handle) (handle as (message: Message) => void)(m)
    }
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      later(resolve, ms)
    })
  }

  /** Holds a lock until dispose. Resolves true if granted, false if another holder has it. */
  function hold(name: string): Promise<boolean> {
    if (!locks) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let answered = false
      locks
        .request(name, { ifAvailable: true }, (lock) => {
          answered = true
          if (!lock) {
            resolve(false)
            return undefined
          }
          resolve(true)
          return new Promise<void>((release) => {
            if (disposed) release()
            else releases.push(release)
          })
        })
        .catch(() => {
          if (!answered) resolve(false)
        })
    })
  }

  function persist(runtimeId: string): void {
    try {
      if (session) session.setItem(names.runtimeSessionKey, runtimeId)
    } catch {
      /* sessionStorage may be blocked; the claim still holds for this page */
    }
  }

  function initialCandidate(): string {
    try {
      const stored = session ? session.getItem(names.runtimeSessionKey) : null
      if (stored && /^r-[0-9a-f]{32}$/.test(stored)) return stored
    } catch {
      /* fall through */
    }
    return mintId('r', random)
  }

  async function claimWithLocks(candidate: string): Promise<RuntimeClaim> {
    // Held before the runtime claim settles, so a settled page always reads as alive.
    await hold(names.pageLockPrefix + pageInstanceId)
    for (let round = 0; round < MAX_CLAIM_ROUNDS; round++) {
      if (await hold(names.runtimeLockPrefix + candidate)) return { runtimeId: candidate, verified: 'lock' }
      candidate = mintId('r', random)
    }
    return { runtimeId: candidate, verified: 'unverified' }
  }

  async function claimWithChannel(candidate: string): Promise<RuntimeClaim> {
    for (let round = 0; round < MAX_CLAIM_ROUNDS; round++) {
      pending = { rid: candidate, lost: false }
      post({ t: 'claim', rid: candidate, from: pageInstanceId })
      await sleep(waitMs)
      const lost = pending.lost
      pending = null
      if (!lost) return { runtimeId: candidate, verified: 'channel' }
      candidate = mintId('r', random)
    }
    return { runtimeId: candidate, verified: 'unverified' }
  }

  function closedPages(): string[] {
    return readIdList(session, names.closedPagesSessionKey)
  }

  function writeClosedPages(list: string[]): void {
    try {
      if (session) session.setItem(names.closedPagesSessionKey, JSON.stringify(list.slice(-CLOSED_PAGES_KEPT)))
    } catch {
      /* without the record a reload's drafts are offered for review, not adoption */
    }
  }

  function onPageHide(event: Event): void {
    // Into the back/forward cache the page may come back: no proof for this
    // tab's next page or for other tabs, so neither record is written.
    if ((event as PageTransitionEvent).persisted) return
    writeClosedPages([...closedPages().filter((id) => id !== pageInstanceId), pageInstanceId])
    try {
      if (!local) return
      // Its own key: a tab closing at the same moment never overwrites it.
      local.setItem(names.closedPagePrefix + pageInstanceId, String(Date.now()))
    } catch {
      /* without the record this page's drafts are offered for review, not adoption */
      return
    }
    pruneClosedPages()
  }

  /** Keeps the newest close records; an older page's drafts are then offered for review. */
  function pruneClosedPages(): void {
    try {
      if (!local || !local.key || !local.removeItem || typeof local.length !== 'number') return
      const records: Array<{ key: string; at: number }> = []
      for (let i = 0; i < local.length; i++) {
        const key = local.key(i)
        if (!key || !key.startsWith(names.closedPagePrefix)) continue
        records.push({ key, at: Number(local.getItem(key)) || 0 })
      }
      if (records.length <= CLOSED_PAGES_LOCAL_KEPT) return
      records.sort((a, b) => a.at - b.at)
      for (const record of records.slice(0, records.length - CLOSED_PAGES_LOCAL_KEPT)) local.removeItem(record.key)
    } catch {
      /* a later close prunes again */
    }
  }

  function onPageShow(event: Event): void {
    // Restored from the back/forward cache: open again.
    if ((event as PageTransitionEvent).persisted) writeClosedPages(closedPages().filter((id) => id !== pageInstanceId))
  }

  function claim(): Promise<RuntimeClaim> {
    if (claimPromise) return claimPromise
    if (pageEvents) {
      pageEvents.addEventListener('pagehide', onPageHide)
      pageEvents.addEventListener('pageshow', onPageShow)
    }
    const candidate = initialCandidate()
    const run = locks ? claimWithLocks(candidate) : channel ? claimWithChannel(candidate) : Promise.resolve({ runtimeId: candidate, verified: 'unverified' as const })
    claimPromise = run.then((result) => {
      settled = result
      persist(result.runtimeId)
      return result
    })
    return claimPromise
  }

  async function heldLockNames(): Promise<Set<string> | null> {
    if (!locks || !locks.query) return null
    try {
      const snapshot = await locks.query()
      return new Set((snapshot.held || []).map((lock) => String(lock.name || '')))
    } catch {
      return null
    }
  }

  function ask(message: Message & { q: string }): Promise<boolean | null> {
    if (!channel || disposed) return Promise.resolve(null)
    return new Promise((resolve) => {
      let done = false
      answers.set(message.q, () => {
        if (done) return
        done = true
        answers.delete(message.q)
        resolve(true)
      })
      post(message)
      later(() => {
        if (done) return
        done = true
        answers.delete(message.q)
        resolve(false)
      }, waitMs)
    })
  }

  function queryId(): string {
    return mintId('d', random).slice(2)
  }

  return {
    pageInstanceId,
    names,
    claim,
    current: () => settled,
    async isPageAlive(id) {
      if (id === pageInstanceId) return true
      const held = await heldLockNames()
      if (held && held.has(names.pageLockPrefix + id)) return true
      // A page that is still starting has written its key but may not hold its lock yet.
      const answered = await ask({ t: 'page?', page: id, q: queryId() })
      return held && answered === null ? false : answered
    },
    async isPageGone(id) {
      if (id === pageInstanceId) return false
      const held = await heldLockNames()
      return held ? !held.has(names.pageLockPrefix + id) : false
    },
    async pageLocks() {
      const held = await heldLockNames()
      if (!held) return null
      return (id) => id === pageInstanceId || held.has(names.pageLockPrefix + id)
    },
    async isRuntimeAlive(id) {
      if (settled && settled.runtimeId === id) return true
      const held = await heldLockNames()
      if (held) return held.has(names.runtimeLockPrefix + id)
      return ask({ t: 'runtime?', rid: id, q: queryId() })
    },
    isLineageLiveElsewhere(draftId) {
      return ask({ t: 'lineage?', draftId, q: queryId() })
    },
    setLineageResponder(responder) {
      lineageResponder = responder
    },
    setContestListener(listener) {
      contestListener = listener
    },
    announceReservationRemoved(page) {
      post({ t: 'unreserved', page })
    },
    wasClosedInThisTab(id) {
      return id !== pageInstanceId && closedPages().includes(id)
    },
    wasPageClosed(id) {
      if (id === pageInstanceId || !local) return false
      try {
        return local.getItem(names.closedPagePrefix + id) !== null
      } catch {
        return false
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (pageEvents) {
        pageEvents.removeEventListener('pagehide', onPageHide)
        pageEvents.removeEventListener('pageshow', onPageShow)
      }
      while (releases.length) {
        const release = releases.pop()
        if (release) release()
      }
      // Pending asks settle as unanswered through their own timeouts.
      answers.clear()
      if (channel) {
        channel.onmessage = null
        try {
          channel.close()
        } catch {
          /* ignore */
        }
      }
    },
  }
}
