/**
 * Minimal IndexedDB fake for editor-recovery Vitest suites.
 *
 * Unlike tests/browser/lib/fake_indexeddb.js it serializes transactions on a
 * database in creation order, which is what real IndexedDB guarantees for
 * overlapping readwrite scopes and what compare-and-set depends on. Writes are
 * staged and applied only at commit; `failCommits` aborts with a
 * QuotaExceededError after the requests succeeded; `failPuts` fails a put
 * request itself with one and leaves the abort to the caller; `throwOnDelete: n` makes
 * the nth next `delete()` throw a DataError synchronously. `rejectOptions` makes
 * `transaction()` throw when given an options argument (no durability support).
 * `onCommit` runs as a readwrite transaction commits. `deleteDatabase` fires
 * `versionchange` on the open connection, then drops the database.
 */

import type { IdbApi } from '../store'

type Row = Record<string, unknown>

interface StoreDef {
  keyPath: string
  rows: Map<string, Row>
}

export interface FakeIdbControls {
  factory: IDBFactory
  /** Every transaction() call: mode and the options argument, if any. */
  log: Array<{ mode: string; options: unknown }>
  failCommits: number
  failPuts: number
  throwOnDelete: number
  rejectOptions: boolean
  openFails: boolean
  /** Opens fire `blocked` and never succeed. */
  openBlocked: boolean
  onCommit: (() => void) | null
  /** Whether a database of that name exists. */
  has(dbName: string): boolean
  rows(dbName: string, store: string): Row[]
}

const tick = (fn: () => void) => setTimeout(fn, 0)

/** IndexedDB orders string keys by code unit, not by locale. */
function compareKeys(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** Dispatches `type` to listeners (how `idb` listens) and to the `on<type>` handler. */
function fire(target: EventTarget, type: string): void {
  const event = new Event(type)
  target.dispatchEvent(event)
  const handler = (target as unknown as Record<string, unknown>)['on' + type]
  if (typeof handler === 'function') handler.call(target, event)
}

class FakeRequest extends EventTarget {
  result: unknown = undefined
  error: unknown = null
  onsuccess: ((e: unknown) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onupgradeneeded: ((e: unknown) => void) | null = null
  onblocked: ((e: unknown) => void) | null = null
}

class FakeDb extends EventTarget {
  readonly stores = new Map<string, StoreDef>()
  onversionchange: (() => void) | null = null
  private queue: FakeTx[] = []
  constructor(readonly controls: FakeIdbControls) {
    super()
  }
  get objectStoreNames() {
    return { contains: (name: string) => this.stores.has(name) }
  }
  createObjectStore(name: string, opts: { keyPath: string }) {
    this.stores.set(name, { keyPath: opts.keyPath, rows: new Map() })
  }
  transaction(names: string | string[], mode: IDBTransactionMode = 'readonly', options?: unknown) {
    if (options !== undefined && this.controls.rejectOptions) throw new TypeError('options not supported')
    this.controls.log.push({ mode, options })
    const tx = new FakeTx(this, Array.isArray(names) ? names : [names], mode)
    this.queue.push(tx)
    if (this.queue.length === 1) tick(() => tx.start())
    return tx
  }
  finished(tx: FakeTx) {
    this.queue = this.queue.filter((t) => t !== tx)
    const next = this.queue[0]
    if (next) tick(() => next.start())
  }
  close() {}
}

interface StoreOps {
  get(key: string): FakeRequest
  getAll(): FakeRequest
  put(value: Row): FakeRequest
  delete(key: string): FakeRequest
}

class FakeStore {
  constructor(ops: StoreOps) {
    Object.assign(this, ops)
  }
}

class FakeTx extends EventTarget {
  oncomplete: (() => void) | null = null
  onabort: (() => void) | null = null
  onerror: (() => void) | null = null
  error: { name: string } | null = null
  private started = false
  private done = false
  private pending = 0
  private waiting: Array<() => void> = []
  private staged = new Map<string, Map<string, Row>>()
  constructor(
    private readonly db: FakeDb,
    private readonly names: string[],
    readonly mode: IDBTransactionMode,
  ) {
    super()
  }

  start() {
    this.started = true
    for (const name of this.names) {
      const def = this.db.stores.get(name)
      if (def) this.staged.set(name, new Map([...def.rows].map(([k, v]) => [k, structuredClone(v)])))
    }
    const waiting = this.waiting
    this.waiting = []
    waiting.forEach((run) => run())
    this.maybeFinish()
  }

  private maybeFinish() {
    tick(() => {
      if (this.done || this.pending > 0 || this.waiting.length) return
      this.done = true
      if (this.mode === 'readwrite' && this.db.controls.failCommits > 0) {
        this.db.controls.failCommits -= 1
        this.error = { name: 'QuotaExceededError' }
        fire(this, 'abort')
      } else {
        if (this.mode === 'readwrite') {
          if (this.db.controls.onCommit) this.db.controls.onCommit()
          for (const [name, rows] of this.staged) (this.db.stores.get(name) as StoreDef).rows = rows
        }
        fire(this, 'complete')
      }
      this.db.finished(this)
    })
  }

  abort() {
    if (this.done) return
    this.done = true
    this.error = this.error || { name: 'AbortError' }
    tick(() => {
      fire(this, 'abort')
      this.db.finished(this)
    })
  }

  objectStore(name: string) {
    const def = this.db.stores.get(name)
    if (!def || !this.names.includes(name)) throw new Error('No such store ' + name)
    const request = (fn: (rows: Map<string, Row>) => unknown, failure?: { name: string }) => {
      const req = new FakeRequest()
      this.pending += 1
      const run = () =>
        tick(() => {
          if (this.done) return
          if (failure) {
            req.error = failure
            fire(req, 'error')
            return
          }
          req.result = fn(this.staged.get(name) as Map<string, Row>)
          this.pending -= 1
          fire(req, 'success')
          this.maybeFinish()
        })
      if (this.started) run()
      else this.waiting.push(run)
      return req
    }
    const writable = () => {
      if (this.mode !== 'readwrite') throw new Error('ReadOnlyError')
    }
    return new FakeStore({
      get: (key) => request((rows) => (rows.has(key) ? structuredClone(rows.get(key)) : undefined)),
      getAll: () => request((rows) => [...rows.keys()].sort(compareKeys).map((k) => structuredClone(rows.get(k)))),
      put: (value) => {
        writable()
        const copy = structuredClone(value)
        let failure: { name: string } | undefined
        if (this.db.controls.failPuts > 0) {
          this.db.controls.failPuts -= 1
          failure = { name: 'QuotaExceededError' }
        }
        return request((rows) => {
          rows.set(String(copy[def.keyPath]), copy)
          return copy[def.keyPath]
        }, failure)
      },
      delete: (key) => {
        writable()
        if (this.db.controls.throwOnDelete > 0 && --this.db.controls.throwOnDelete === 0) {
          throw Object.assign(new Error('DataError'), { name: 'DataError' })
        }
        return request((rows) => {
          rows.delete(key)
          return undefined
        })
      },
    }) as FakeStore & StoreOps
  }
}

class FakeUnused {}

// `idb` recognizes IndexedDB objects by these globals; jsdom has none.
Object.assign(globalThis, {
  IDBRequest: FakeRequest,
  IDBDatabase: FakeDb,
  IDBTransaction: FakeTx,
  IDBObjectStore: FakeStore,
  IDBIndex: FakeUnused,
  IDBCursor: FakeUnused,
})
/**
 * A fresh instance of the vendored `idb` the page loads as `window.idb`. Each
 * instance caches the IDB* globals it sees first, so a test that swaps them
 * loads its own.
 */
export async function loadVendorIdb(): Promise<IdbApi> {
  // No Node typings in this package, so `node:module` is loaded by name.
  const nodeModule = 'node:module'
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire: (url: string) => { (id: string): unknown; resolve(id: string): string; cache: Record<string, unknown> }
  }
  const require = createRequire(import.meta.url)
  const path = require.resolve('../../../../../frontend/vendor/idb/idb.min.js')
  delete require.cache[path]
  return require(path) as IdbApi
}

window.idb = await loadVendorIdb()

export function createFakeIdb(): FakeIdbControls {
  const databases = new Map<string, FakeDb>()
  const controls: FakeIdbControls = {
    factory: null as unknown as IDBFactory,
    log: [],
    failCommits: 0,
    failPuts: 0,
    throwOnDelete: 0,
    rejectOptions: false,
    openFails: false,
    openBlocked: false,
    onCommit: null,
    has: (dbName) => databases.has(dbName),
    rows(dbName, store) {
      const db = databases.get(dbName)
      const def = db && db.stores.get(store)
      return def ? [...def.rows.values()].map((row) => structuredClone(row)) : []
    },
  }
  controls.factory = {
    open(name: string, version: number) {
      const req = new FakeRequest()
      tick(() => {
        if (controls.openBlocked) {
          fire(req, 'blocked')
          return
        }
        if (controls.openFails) {
          req.error = { name: 'UnknownError' }
          fire(req, 'error')
          return
        }
        let db = databases.get(name)
        const fresh = !db
        if (!db) {
          db = new FakeDb(controls)
          databases.set(name, db)
        }
        req.result = db
        if (fresh && version >= 1) fire(req, 'upgradeneeded')
        fire(req, 'success')
      })
      return req
    },
    deleteDatabase(name: string) {
      const req = new FakeRequest()
      tick(() => {
        const db = databases.get(name)
        if (db) fire(db, 'versionchange')
        databases.delete(name)
        fire(req, 'success')
      })
      return req
    },
  } as unknown as IDBFactory
  return controls
}

/** Manual scheduler for writer timers. `advance(ms)` runs due callbacks in time order. */
export function createManualScheduler() {
  let clock = 0
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void; seq: number }>()
  return {
    now: () => clock,
    set(fn: () => void, ms: number) {
      seq += 1
      timers.set(seq, { at: clock + ms, fn, seq })
      return seq
    },
    clear(handle: unknown) {
      timers.delete(handle as number)
    },
    pending: () => timers.size,
    advance(ms: number) {
      const end = clock + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[1].seq - b[1].seq)[0]
        if (!due) break
        timers.delete(due[0])
        clock = due[1].at
        due[1].fn()
      }
      clock = end
    },
  }
}

// A timer shorter than this would fire within settle()'s 40 timer turns.
const SHORT_MS = 50
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const shortTimers = new Set<unknown>()

globalThis.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
  const id = realSetTimeout(() => {
    shortTimers.delete(id)
    handler(...args)
  }, ms)
  if (!((ms ?? 0) >= SHORT_MS)) shortTimers.add(id)
  return id
}) as typeof setTimeout
globalThis.clearTimeout = ((id: Parameters<typeof clearTimeout>[0]) => {
  shortTimers.delete(id)
  realClearTimeout(id)
}) as typeof clearTimeout

function macrotask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

/**
 * Lets real-timer IndexedDB work (fake transactions) settle: up to `rounds`
 * timer turns, ending early once no short timer is pending.
 */
export async function settle(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (shortTimers.size === 0) {
      await macrotask()
      if (shortTimers.size === 0) return
    }
    await new Promise((resolve) => realSetTimeout(resolve, 0))
  }
}
