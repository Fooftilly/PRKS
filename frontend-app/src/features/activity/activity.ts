/**
 * What this account opened and searched last (#2389). The server keeps the
 * list, so it is the same in every browser. This browser keeps a copy, which
 * Search or jump shows at once and offline, with the entries that the server
 * did not get yet. The server answers each change with its list, which takes
 * the place of the copy.
 */
import { accountStorage } from '../../api/account-storage'
import { newRequestId } from '../../api/request-id'
import { fetchActivity, sendActivity } from '../../api/activity'
import { noteFinalPrksTransportFailure, PrksApiError } from '../../api/http'
import type { Activity, SavedViewSearch } from '../../api/generated/openapi'

const STORE_PREFIX = 'prks.activity.v1:'
const STORE_NAME = 'own'
/** What the server keeps too. */
const RECORDS_KEPT = 30
const SEARCHES_KEPT = 10

export type RecentType = 'work' | 'project'

/** `at` is a time by the clock of the server, or of this device for an entry that is not sent. */
export interface RecentRecord {
  readonly type: RecentType
  readonly id: string
  readonly title: string
  readonly page: number | null
  readonly at: number
}

export interface RecentSearch {
  readonly search: SavedViewSearch
  readonly results: number
  readonly at: number
}

export interface ActivityView {
  readonly records: readonly RecentRecord[]
  readonly searches: readonly RecentSearch[]
  readonly keepSearches: boolean
}

export interface OwnActivity {
  view(): ActivityView
  opened(type: RecentType, id: string, title: string): void
  searched(search: SavedViewSearch, results: number): void
  /** The record is gone: it leaves the list of this browser. The server leaves it out by itself. */
  forget(type: RecentType, id: string): void
  clearSearches(): void
  setKeepSearches(keep: boolean): void
  /** Sends what waits, or reads the list of the server. */
  refresh(): Promise<void>
  subscribe(listener: () => void): () => void
}

interface Held extends ActivityView {
  /** Not sent, the newest first. */
  readonly opened: readonly RecentRecord[]
  readonly searched: readonly RecentSearch[]
  /** When the searches were cleared here, until the server knows it. */
  readonly clearedAt: number | null
  /** When the switch was used here, until the server knows it. */
  readonly choseAt: number | null
  /** The change of the server's list that this copy holds. */
  readonly changedAt: string
  /** Another one after each answer and each deletion: a request that began before it can hold an older list. */
  readonly stamp: string
}

const EMPTY: Held = {
  records: [], searches: [], keepSearches: true, opened: [], searched: [], clearedAt: null, choseAt: null,
  changedAt: '', stamp: '',
}

const recordKey = (row: { type: string, id: string }) => `${row.type}:${row.id}`
const searchKey = ({ search: s }: RecentSearch) => JSON.stringify([s.mode, s.q, s.tag, s.author, s.publisher, s.copy_kind, s.copy_place])

/** `rows` with the first of each key only, and at most `most`. */
function firstOfEach<T>(rows: readonly T[], keyOf: (row: T) => string, most: number): T[] {
  const byKey = new Map<string, T>()
  for (const row of rows) if (!byKey.has(keyOf(row))) byKey.set(keyOf(row), row)
  return [...byKey.values()].slice(0, most)
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const rows = <T>(value: unknown, fits: (row: Record<string, unknown>) => boolean) =>
  (Array.isArray(value) ? value.filter((row) => isObject(row) && fits(row)) : []) as T[]
const records = (value: unknown) => rows<RecentRecord>(value, (row) =>
  (row.type === 'work' || row.type === 'project') && typeof row.id === 'string' && typeof row.title === 'string'
  && typeof row.at === 'number')
const searches = (value: unknown) => rows<RecentSearch>(value, (row) =>
  isObject(row.search) && typeof row.results === 'number' && typeof row.at === 'number')

function readHeld(value: unknown): Held {
  if (!isObject(value)) return EMPTY
  return {
    records: records(value.records),
    searches: searches(value.searches),
    keepSearches: value.keepSearches !== false,
    opened: records(value.opened),
    searched: searches(value.searched),
    clearedAt: typeof value.clearedAt === 'number' ? value.clearedAt : null,
    choseAt: typeof value.choseAt === 'number' ? value.choseAt : null,
    changedAt: typeof value.changedAt === 'string' ? value.changedAt : '',
    stamp: typeof value.stamp === 'string' ? value.stamp : '',
  }
}

const waits = (held: Held) =>
  held.opened.length > 0 || held.searched.length > 0 || held.clearedAt !== null || held.choseAt !== null

export function registerActivity(target: Window): () => void {
  const storage = accountStorage(target, STORE_PREFIX)
  /** What this page holds when the browser keeps nothing: storage can be full or denied. */
  let unstored: { readonly account: string, readonly held: Held } | null = null
  const account = () => `${storage.key() ?? ''}:${storage.epoch()}`
  const read = () => unstored?.account === account() ? unstored.held : readHeld(storage.read(STORE_NAME))
  const listeners = new Set<() => void>()

  /** Projects that wait in the queue of this device: made here or deleted here. */
  let making = new Set<unknown>()
  let deleting = new Set<unknown>()
  /** Made on the server, while the queue can still hold the change. */
  const made = new Set<string>()

  async function readQueue(): Promise<void> {
    const operations = await target.prksProjectOperations?.().catch(() => null)
    if (!operations) return
    const waiting = (name: string) => new Set<unknown>(operations
      .filter((op) => op.operation === name && op.status !== 'acknowledged' && op.status !== 'conflict')
      .map((op) => op.entity_id))
    making = waiting('CREATE_PROJECT')
    deleting = waiting('DELETE_PROJECT')
  }

  const isMade = ({ type, id }: RecentRecord) => made.has(recordKey({ type, id }))
    || !(type === 'work' ? target.prksIsLivePendingWorkCreation?.(id) : making.has(id))

  function write(held: Held): void {
    unstored = storage.write(STORE_NAME, held) ? null : { account: account(), held }
    for (const listener of listeners) listener()
  }

  const userId = () => {
    const value = (target.prksBrowserScope?.current?.() as { userId?: unknown } | null | undefined)?.userId
    return typeof value === 'string' ? value : null
  }

  /** What waits without what was in `sent`: a change can come while a request runs. */
  function withoutSent(now: Held, sent: Held): Pick<Held, 'opened' | 'searched' | 'clearedAt' | 'choseAt'> {
    const left = <T extends { at: number }>(all: readonly T[], done: readonly T[], keyOf: (row: T) => string) =>
      all.filter((row) => !done.some((other) => other.at === row.at && keyOf(other) === keyOf(row)))
    return {
      opened: left(now.opened, sent.opened, recordKey),
      searched: left(now.searched, sent.searched, searchKey),
      clearedAt: now.clearedAt === sent.clearedAt ? null : now.clearedAt,
      choseAt: now.choseAt === sent.choseAt && now.keepSearches === sent.keepSearches ? null : now.choseAt,
    }
  }

  function take(answer: Activity, sent: Held): void {
    const now = read()
    const waiting = withoutSent(now, sent)
    // Another tab can hold a later list than the answer to this one.
    if (answer.changed_at < now.changedAt) return write({ ...now, ...waiting })
    // `changed_at` does not tell that a record was deleted or renamed.
    if (now.stamp !== sent.stamp) {
      again = true
      return write({ ...now, ...waiting })
    }
    const { clearedAt, choseAt } = waiting
    const keepSearches = choseAt !== null ? now.keepSearches : answer.keep_searches
    write({
      records: answer.records.map((row) => ({ ...row, at: Date.parse(row.at) })),
      searches: clearedAt !== null || !keepSearches
        ? [] : answer.searches.map((row) => ({ ...row, at: Date.parse(row.at) })),
      keepSearches,
      changedAt: answer.changed_at,
      stamp: newRequestId(),
      ...waiting,
    })
  }

  let running: Promise<void> | null = null
  let again = false

  /** True when the server answered. */
  async function sync(): Promise<boolean> {
    const key = storage.key()
    const user = userId()
    // The list goes out when the connection is back.
    if (!key || !user || target.prksOfflineRuntimeState?.() === 'offline') return false
    await readQueue()
    if (storage.key() !== key) return false
    const held = read()
    // The server skips a record that it does not know yet, so such an entry stays here.
    const sent = { ...held, opened: held.opened.filter(isMade) }
    const age = (at: number) => Math.max(0, Date.now() - at)
    try {
      const answer = waits(sent)
        ? await sendActivity({
            user_id: user,
            opened: sent.opened.map((row) => ({ type: row.type, id: row.id, age_ms: age(row.at) })),
            searched: sent.searched.map((row) => ({ search: row.search, results: row.results, age_ms: age(row.at) })),
            ...(sent.clearedAt === null ? {} : { cleared_age_ms: age(sent.clearedAt) }),
            ...(sent.choseAt === null ? {} : { keep_searches: sent.keepSearches, keep_age_ms: age(sent.choseAt) }),
          })
        : await fetchActivity()
      // Another tab can sign in as somebody else while this one still shows the first account.
      if (storage.key() !== key || answer.user_id !== user) return false
      take(answer, sent)
      return true
    } catch (error) {
      noteFinalPrksTransportFailure(error)
      // An entry that the server cannot keep would stop every later one.
      if (error instanceof PrksApiError && error.status === 400 && storage.key() === key) {
        const now = read()
        write({ ...now, ...withoutSent(now, sent) })
      }
      return false
    }
  }

  /** One request at a time: the answer of an older one would bring back an older list. */
  function refresh(): Promise<void> {
    again = true
    running ??= (async () => {
      while (again) {
        again = false
        if (!await sync()) break
      }
    })().finally(() => { running = null })
    return running
  }

  function change(next: (held: Held) => Held): void {
    if (!storage.key()) return
    write(next(read()))
    void refresh()
  }

  target.prksActivity = {
    view() {
      const held = read()
      return {
        records: firstOfEach([...held.opened, ...held.records], recordKey, RECORDS_KEPT)
          .filter((row) => row.type !== 'project' || !deleting.has(row.id)),
        searches: held.keepSearches ? firstOfEach([...held.searched, ...held.searches], searchKey, SEARCHES_KEPT) : [],
        keepSearches: held.keepSearches,
      }
    },
    opened(type, id, title) {
      change((held) => {
        const page = held.records.find((row) => row.type === type && row.id === id)?.page ?? null
        const row = { type, id, title, page, at: Date.now() }
        return { ...held, opened: firstOfEach([row, ...held.opened], recordKey, RECORDS_KEPT) }
      })
    },
    searched(search, results) {
      if (!read().keepSearches) return
      const row = { search, results, at: Date.now() }
      change((held) => ({ ...held, searched: firstOfEach([row, ...held.searched], searchKey, SEARCHES_KEPT) }))
    },
    forget(type, id) {
      const held = read()
      const others = (row: RecentRecord) => row.type !== type || row.id !== id
      if (!running && held.opened.every(others) && held.records.every(others)) return
      write({ ...held, opened: held.opened.filter(others), records: held.records.filter(others), stamp: newRequestId() })
    },
    clearSearches() {
      change((held) => ({ ...held, searches: [], searched: [], clearedAt: Date.now() }))
    },
    setKeepSearches(keep) {
      change((held) => {
        const now = Date.now()
        // The server may never hear that the switch was off here, so the clear says it, up to now.
        const wasOff = !held.keepSearches && held.choseAt !== null
        return {
          ...held, keepSearches: keep, choseAt: now,
          ...(keep ? {} : { searches: [], searched: [] }), ...(!keep || wasOff ? { clearedAt: now } : {}),
        }
      })
    },
    refresh,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  target.prksActivityStoredNames = storage.storedNames

  const sendWaiting = () => { if (waits(read())) void refresh() }
  void readQueue()
  void target.prksBrowserScope?.resolve?.().then(sendWaiting, () => {})
  const stops = [
    target.prksOfflineRuntimeSubscribe?.((state) => { if (state === 'online') sendWaiting() }),
    target.prksBrowserScope?.subscribe?.((event) => { if (event.type === 'signed-in') sendWaiting() }),
    target.prksSync?.subscribe?.((event) => {
      // Another tab can own the runner: it relays what the server answered.
      const { relayed } = (event ?? {}) as { relayed?: unknown }
      const { acknowledged, operation, op } =
        (relayed ?? event ?? {}) as { acknowledged?: unknown, operation?: unknown, op?: { entity_id?: unknown } }
      const id = op?.entity_id
      if (acknowledged && typeof id === 'string') {
        if (operation === 'DELETE_WORK') target.prksActivity?.forget('work', id)
        if (operation === 'DELETE_PROJECT') target.prksActivity?.forget('project', id)
        if (operation === 'CREATE_WORK' || operation === 'CREATE_PROJECT') {
          made.add(`${operation === 'CREATE_WORK' ? 'work' : 'project'}:${id}`)
          sendWaiting()
        }
      }
      void readQueue()
    }),
  ]
  return () => {
    stops.forEach((stop) => stop?.())
    delete target.prksActivity
    delete target.prksActivityStoredNames
  }
}
