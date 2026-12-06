import { afterEach, describe, expect, it } from 'vitest'
import { BODIES_STORE, DRAFTS_STORE, UNKNOWN_BASE, recoveryNames, type DraftOwner, type DraftPipeline, type DraftRecord } from './schema'
import { createRecoveryStore, forkedDraftId, recoveryDatabaseExists, type CreateLineage, type RecoveryStore } from './store'
import { createFakeIdb, loadVendorIdb, type FakeIdbControls } from './test-support/fake-idb'
import vendorIdbVersion from '../../../../frontend/vendor/idb/VERSION?raw'
import packageJson from '../../../package.json'
import { TEST_NAMES } from './test-support/fake-env'

const owner = (pageInstanceId: string, runtimeId = 'r-1'): DraftOwner => ({ runtimeId, pageInstanceId, paneId: 'tab-1', claimedAt: 1 })
const lineage = (pageInstanceId: string): CreateLineage => ({
  kind: 'work-research-note',
  entityType: 'work',
  entityId: 'w1',
  owner: owner(pageInstanceId),
  base: { revision: 3, length: 4, fingerprint: 'f'.repeat(32), source: 'server' },
})

function setup(extra: Partial<Parameters<typeof createRecoveryStore>[0]> = {}): { idb: FakeIdbControls; store: RecoveryStore } {
  const idb = createFakeIdb()
  return { idb, store: createRecoveryStore({ indexedDB: idb.factory, now: () => 1000, ...extra, name: TEST_NAMES.dbName }) }
}

async function seed(store: RecoveryStore, draftId = 'd-a', page = 'p-a', generation = 1, body = 'body one'): Promise<void> {
  expect(await store.writeGeneration({ draftId, pageInstanceId: page, generation, body, create: lineage(page) })).toBe('ok')
}

describe('recovery store', () => {
  const idbGlobals = ['IDBRequest', 'IDBTransaction', 'IDBObjectStore', 'IDBIndex', 'IDBCursor', 'IDBDatabase'] as const
  const originals = Object.fromEntries(idbGlobals.map((key) => [key, (globalThis as Record<string, unknown>)[key]]))
  afterEach(() => {
    Object.assign(globalThis, originals)
  })

  it("uses its scope's own database, never the queue's", async () => {
    const { idb, store } = setup()
    await seed(store)
    expect(TEST_NAMES.dbName).toBe('prks-editor-recovery-v2:IN-test.LIB-test.U-test')
    expect(idb.rows(TEST_NAMES.dbName, DRAFTS_STORE)).toHaveLength(1)
    expect(idb.rows('prks-local-v2:IN-test.LIB-test.U-test', 'operations')).toEqual([])
  })

  it("never shows one account's drafts to another account in the same browser", async () => {
    const idb = createFakeIdb()
    const a = createRecoveryStore({ indexedDB: idb.factory, name: recoveryNames('IN-1.LIB-1.U-a').dbName })
    const b = createRecoveryStore({ indexedDB: idb.factory, name: recoveryNames('IN-1.LIB-1.U-b').dbName })
    await seed(a, 'd-a', 'p-a', 1, 'account A text')
    expect(await a.listAll()).toHaveLength(1)
    expect(await b.listAll()).toEqual([])
    a.close()
    b.close()
  })

  it('has no unscoped database: a store without a name refuses to exist', () => {
    expect(() => createRecoveryStore({ indexedDB: createFakeIdb().factory, name: '' })).toThrow(/signed-in scope/)
    expect(() => recoveryNames('')).toThrow(/signed-in scope/)
    expect(() => recoveryNames('IN-1.LIB-1')).toThrow(/signed-in scope/)
    expect(() => recoveryNames('IN-1.LIB-1.U a')).toThrow(/signed-in scope/)
  })

  it('writes metadata and body together with matching generations', async () => {
    const { store } = setup()
    await seed(store)
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 2, body: 'body two' })).toBe('ok')
    const record = (await store.get('d-a')) as DraftRecord
    expect(record).toMatchObject({ v: 1, generation: 2, bodyLength: 8, entityKey: 'work-research-note:w1', status: 'active' })
    expect(await store.getBody('d-a')).toEqual({ draftId: 'd-a', generation: 2, body: 'body two' })
  })

  it('never leaves metadata and body diverged when the commit aborts', async () => {
    const { idb, store } = setup()
    await seed(store)
    idb.failCommits = 1
    await expect(store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 2, body: 'lost' })).rejects.toMatchObject({
      code: 'quota',
    })
    expect((await store.get('d-a'))?.generation).toBe(1)
    expect(await store.getBody('d-a')).toMatchObject({ generation: 1, body: 'body one' })
  })

  it('reports quota when a put request itself fails, keeps the old rows and commits the next attempt', async () => {
    const { idb, store } = setup()
    await seed(store)
    idb.failPuts = 1
    await expect(store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 2, body: 'lost' })).rejects.toMatchObject({
      code: 'quota',
    })
    expect((await store.get('d-a'))?.generation).toBe(1)
    expect(await store.getBody('d-a')).toMatchObject({ generation: 1, body: 'body one' })
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 2, body: 'kept' })).toBe('ok')
    expect(await store.getBody('d-a')).toMatchObject({ generation: 2, body: 'kept' })
  })

  it('rolls back every request and reports aborted when a check throws mid-transaction', async () => {
    let fail = false
    const { idb, store } = setup({
      fingerprint: (text: string) => {
        if (fail) throw new Error('fingerprint failed')
        return text.length.toString(16).padStart(32, '0')
      },
    })
    await seed(store, 'd-a', 'p-a', 1, 'body one')
    fail = true
    await expect(store.deleteIfEqual('d-a', 'body one')).rejects.toMatchObject({ code: 'aborted' })
    fail = false
    expect(idb.rows(TEST_NAMES.dbName, DRAFTS_STORE)).toHaveLength(1)
    expect(await store.getBody('d-a')).toMatchObject({ generation: 1, body: 'body one' })
    expect(await store.deleteIfEqual('d-a', 'body one')).toBe('deleted')
  })

  it('reports a blocked open and opens again on the next call', async () => {
    const { idb, store } = setup()
    idb.openBlocked = true
    await expect(store.get('d-a')).rejects.toMatchObject({ code: 'blocked' })
    idb.openBlocked = false
    await seed(store)
    expect(await store.getBody('d-a')).toMatchObject({ body: 'body one' })
  })

  it('keeps generations monotonic and lets only the owner page write', async () => {
    const { store } = setup()
    await seed(store, 'd-a', 'p-a', 5)
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 5, body: 'same gen' })).toBe('stale')
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 4, body: 'older' })).toBe('stale')
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-b', generation: 9, body: 'intruder' })).toBe('not-owner')
    expect(await store.writeGeneration({ draftId: 'd-missing', pageInstanceId: 'p-a', generation: 9, body: 'x' })).toBe('missing')
    expect(await store.getBody('d-a')).toMatchObject({ generation: 5, body: 'body one' })
  })

  it('updates base and pipeline in place for the owner page only, never the body', async () => {
    const { store } = setup()
    await seed(store, 'd-a', 'p-a', 4, 'kept body')
    const pipeline: DraftPipeline = {
      state: 'blocked',
      queuedOpId: null,
      queuedGeneration: 0,
      blockedBase: { revision: 3, length: 4, fingerprint: 'f'.repeat(32) },
      ownQueued: { opId: 'op-1', textLength: 2, textFingerprint: 'e'.repeat(32), base: { revision: 3, length: 4, fingerprint: 'f'.repeat(32) } },
    }
    const base = { revision: 9, length: 2, fingerprint: 'c'.repeat(32), source: 'server' as const }
    expect(await store.updateLineage({ draftId: 'd-a', pageInstanceId: 'p-other', pipeline })).toBe('not-owner')
    expect((await store.get('d-a'))?.pipeline).toBeNull()
    expect(await store.updateLineage({ draftId: 'd-a', pageInstanceId: 'p-a', base, pipeline })).toBe('ok')
    const record = (await store.get('d-a')) as DraftRecord
    expect(record).toMatchObject({ generation: 4, base, pipeline })
    expect(await store.getBody('d-a')).toEqual({ draftId: 'd-a', generation: 4, body: 'kept body' })
    // The next body write keeps the stored pipeline unless it brings its own.
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 5, body: 'next' })).toBe('ok')
    expect((await store.get('d-a'))?.pipeline).toEqual(pipeline)
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 6, body: 'n', pipeline: null })).toBe('ok')
    expect((await store.get('d-a'))?.pipeline).toBeNull()
    expect(await store.updateLineage({ draftId: 'd-missing', pageInstanceId: 'p-a', base })).toBe('missing')
    await store.discard('d-a', { kind: 'work-research-note', entityType: 'work', entityId: 'w1', generation: 6, pageInstanceId: 'p-a' })
    expect(await store.updateLineage({ draftId: 'd-a', pageInstanceId: 'p-a', base })).toBe('missing')
  })

  it('adopts by compare-and-set: of two simultaneous adopters exactly one wins', async () => {
    const { store } = setup()
    await seed(store, 'd-a', 'p-dead', 3)
    const [one, two] = await Promise.all([
      store.adopt('d-a', 'p-dead', owner('p-one', 'r-one')),
      store.adopt('d-a', 'p-dead', owner('p-two', 'r-two')),
    ])
    expect([one.outcome, two.outcome].sort()).toEqual(['conflict', 'ok'])
    const winner = one.outcome === 'ok' ? 'p-one' : 'p-two'
    expect((await store.get('d-a'))?.owner.pageInstanceId).toBe(winner)
    // The old owner can no longer write the adopted lineage.
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-dead', generation: 4, body: 'late' })).toBe('not-owner')
  })

  it('refuses an adoption decided on an older generation', async () => {
    const { store } = setup()
    await seed(store, 'd-a', 'p-dead', 3)
    expect(await store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-dead', generation: 4, body: 'newer' })).toBe('ok')
    expect((await store.adopt('d-a', 'p-dead', owner('p-me'), 3)).outcome).toBe('conflict')
    expect((await store.get('d-a'))?.owner.pageInstanceId).toBe('p-dead')
    expect((await store.adopt('d-a', 'p-dead', owner('p-me'), 4)).outcome).toBe('ok')
  })

  it('discards a reviewed record only while it is exactly what was reviewed', async () => {
    const { store } = setup()
    await seed(store, 'd-a', 'p-dead', 3, 'reviewed')
    const reviewed = { pageInstanceId: 'p-dead', generation: 3, status: 'active' as const }
    // Adopted meanwhile, or extended meanwhile: kept.
    await store.adopt('d-a', 'p-dead', owner('p-other'))
    expect(await store.discard('d-a', undefined, reviewed)).toBe('kept')
    expect(await store.discard('d-a', undefined, { ...reviewed, pageInstanceId: 'p-other', generation: 2 })).toBe('kept')
    expect(await store.discard('d-a', undefined, { ...reviewed, pageInstanceId: 'p-other', status: 'tail-missing' })).toBe('kept')
    expect(await store.getBody('d-a')).toMatchObject({ body: 'reviewed' })
    expect(await store.discard('d-a', undefined, { ...reviewed, pageInstanceId: 'p-other' })).toBe('deleted')
    expect(await store.get('d-a')).toBeNull()
    expect(await store.discard('d-a', undefined, reviewed)).toBe('missing')
  })

  it('clears on acknowledgement only for the exact generation and body', async () => {
    const { store } = setup()
    await seed(store, 'd-a', 'p-a', 2, 'acked body')
    expect(await store.deleteIfAcknowledged('d-a', 1, 'acked body')).toBe('kept')
    expect(await store.deleteIfAcknowledged('d-a', 2, 'acked bodY')).toBe('kept')
    expect(await store.deleteIfAcknowledged('d-a', 2, 'acked body')).toBe('deleted')
    expect(await store.get('d-a')).toBeNull()
    expect(await store.getBody('d-a')).toBeNull()
  })

  it('clears on acknowledgement only while the expected page still owns the lineage', async () => {
    const { store } = setup()
    await seed(store, 'd-a', 'p-dead', 2, 'acked body')
    await store.adopt('d-a', 'p-dead', owner('p-new', 'r-new'))
    expect(await store.deleteIfAcknowledged('d-a', 2, 'acked body', 'p-dead')).toBe('kept')
    expect(await store.deleteIfAcknowledged('d-a', 2, 'acked body', 'p-new')).toBe('deleted')
  })

  it('keeps a different body when an injected fingerprint collides', async () => {
    const { store } = setup({ fingerprint: () => '0'.repeat(32) })
    await seed(store, 'd-a', 'p-a', 2, 'draft text A')
    expect(await store.deleteIfAcknowledged('d-a', 2, 'draft text B')).toBe('kept')
    expect(await store.deleteIfEqual('d-a', 'draft text B')).toBe('kept')
    expect(await store.deleteIfEqual('d-a', 'draft text A')).toBe('deleted')
  })

  it('never deletes or rewrites a record from a newer schema', async () => {
    const { idb, store } = setup()
    await seed(store)
    // Simulate a newer PRKS having rewritten the record.
    const newer = createRecoveryStore({ name: TEST_NAMES.dbName, indexedDB: idb.factory })
    await newer.writeGeneration({ draftId: 'd-new', pageInstanceId: 'p-a', generation: 1, body: 'b', create: lineage('p-a') })
    const raw = idb.rows(TEST_NAMES.dbName, DRAFTS_STORE).find((r) => r.draftId === 'd-new') as Record<string, unknown>
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = idb.factory.open(TEST_NAMES.dbName, 1)
      req.onsuccess = () => resolve(req.result)
    })
    await new Promise<void>((resolve) => {
      const tx = db.transaction([DRAFTS_STORE, BODIES_STORE], 'readwrite')
      tx.objectStore(DRAFTS_STORE).put({ ...raw, v: 2 })
      tx.oncomplete = () => resolve()
    })
    expect(await store.writeGeneration({ draftId: 'd-new', pageInstanceId: 'p-a', generation: 2, body: 'x' })).toBe('unsupported')
    expect(await store.discard('d-new')).toBe('unsupported')
    expect(await store.deleteIfEqual('d-new', 'b')).toBe('unsupported')
    expect(await store.deleteIfAcknowledged('d-new', 1, 'b')).toBe('unsupported')
    expect((await store.get('d-new'))?.v).toBe(2)
  })

  it('has no age-based deletion', async () => {
    let clock = 0
    const idb = createFakeIdb()
    const store = createRecoveryStore({ name: TEST_NAMES.dbName, indexedDB: idb.factory, now: () => clock })
    await store.writeGeneration({ draftId: 'd-old', pageInstanceId: 'p-a', generation: 1, body: 'old', create: lineage('p-a') })
    clock = 10 * 365 * 24 * 3600 * 1000
    await store.writeGeneration({ draftId: 'd-new', pageInstanceId: 'p-b', generation: 1, body: 'new', create: lineage('p-b') })
    await store.listAll()
    expect((await store.listAll()).map((r) => r.draftId).sort()).toEqual(['d-new', 'd-old'])
  })

  it('lists lineages by entity without loading bodies', async () => {
    const { store } = setup()
    await seed(store, 'd-a', 'p-a')
    await seed(store, 'd-b', 'p-b')
    await store.writeGeneration({
      draftId: 'd-c',
      pageInstanceId: 'p-c',
      generation: 1,
      body: 'x',
      create: { ...lineage('p-c'), entityId: 'w2' },
    })
    const rows = await store.listByEntity('work-research-note', 'w1')
    expect(rows.map((r) => r.draftId).sort()).toEqual(['d-a', 'd-b'])
    expect(rows.every((r) => !('body' in r))).toBe(true)
  })

  describe('durability', () => {
    it('requests relaxed durability when the prototype exposes it', async () => {
      ;(globalThis as { IDBTransaction?: unknown }).IDBTransaction = class {
        get durability() {
          return 'default'
        }
      }
      const { idb, store } = setup()
      await seed(store)
      const writes = idb.log.filter((e) => e.mode === 'readwrite')
      expect(writes.length).toBeGreaterThan(0)
      expect(writes.every((e) => (e.options as { durability?: string })?.durability === 'relaxed')).toBe(true)
      expect(store.lastDurability()).toBe('relaxed')
    })

    it('falls back to a plain transaction when the prototype has no durability', async () => {
      ;(globalThis as { IDBTransaction?: unknown }).IDBTransaction = class {}
      const { idb, store } = setup()
      await seed(store)
      expect(idb.log.filter((e) => e.mode === 'readwrite').every((e) => e.options === undefined)).toBe(true)
      expect(store.lastDurability()).toBe('default')
    })

    it('falls back when transaction() rejects the options argument', async () => {
      const { idb, store } = setup({ durability: 'relaxed' })
      idb.rejectOptions = true
      await seed(store)
      expect(await store.getBody('d-a')).toMatchObject({ body: 'body one' })
      expect(store.lastDurability()).toBe('default')
    })
  })

  it('reports an unavailable database and retries the open later', async () => {
    const { idb, store } = setup()
    idb.openFails = true
    await expect(store.listAll()).rejects.toMatchObject({ code: 'unavailable' })
    idb.openFails = false
    expect(await store.listAll()).toEqual([])
  })

  it('types the store against the idb version the page loads', () => {
    expect(vendorIdbVersion.split('\n')[0]).toBe(packageJson.devDependencies.idb)
  })

  it('works against the repository fake IndexedDB used by the classic selftests', async () => {
    // CommonJS selftest helper; loaded through Node's require (no Node typings in this package).
    const nodeModule = 'node:module'
    const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
      createRequire: (url: string) => (id: string) => unknown
    }
    const require = createRequire(import.meta.url)
    const { createFakeIndexedDBFactory } = require('../../../../tests/browser/lib/fake_indexeddb.js') as {
      createFakeIndexedDBFactory: () => IDBFactory
    }
    const indexedDB = createFakeIndexedDBFactory()
    const idb = await loadVendorIdb()
    const store = createRecoveryStore({ name: TEST_NAMES.dbName, indexedDB, idb })
    expect(await store.writeGeneration({ draftId: 'd-r', pageInstanceId: 'p-a', generation: 1, body: 'repo fake', create: lineage('p-a') })).toBe(
      'ok',
    )
    expect(await store.getBody('d-r')).toMatchObject({ generation: 1, body: 'repo fake' })
    expect(await store.deleteIfAcknowledged('d-r', 1, 'repo fake')).toBe('deleted')
  })

  describe('emergency merge', () => {
    const payload = (page: string) => ({ v: 1, pageInstanceId: page, runtimeId: 'r-dead', at: 50, entries: [] })

    it('writes a newer tail into the dead page lineage, keeping its owner', async () => {
      const { store } = setup()
      await seed(store, 'd-a', 'p-dead', 3)
      const entry = { draftId: 'd-a', kind: 'work-research-note' as const, entityType: 'work' as const, entityId: 'w1', generation: 4, committedGeneration: 3, body: 'tail' }
      expect(await store.applyEmergencyEntry(payload('p-dead'), entry)).toBe('written')
      expect(await store.getBody('d-a')).toMatchObject({ generation: 4, body: 'tail' })
      expect((await store.get('d-a'))?.owner.pageInstanceId).toBe('p-dead')
      expect(await store.applyEmergencyEntry(payload('p-dead'), entry)).toBe('noop')
    })

    it('takes the base and pane from the entry for a same-owner tail', async () => {
      const { store } = setup()
      await seed(store, 'd-a', 'p-dead', 3)
      const newerBase = { revision: 42, length: 9, fingerprint: 'c'.repeat(32), source: 'server' as const }
      const entry = {
        draftId: 'd-a',
        kind: 'work-research-note' as const,
        entityType: 'work' as const,
        entityId: 'w1',
        generation: 4,
        committedGeneration: 3,
        body: 'tail on the newer base',
        lineage: { createdAt: 1, owner: { runtimeId: 'r-dead', pageInstanceId: 'p-dead', paneId: 'tab-9' }, base: newerBase },
      }
      expect(await store.applyEmergencyEntry(payload('p-dead'), entry)).toBe('written')
      const record = await store.get('d-a')
      expect(record?.base).toEqual(newerBase)
      expect(record?.owner).toMatchObject({ pageInstanceId: 'p-dead', paneId: 'tab-9' })
    })

    // #1576: a lineage update the page could not commit names this lineage's queued row.
    it('takes the pipeline from the entry, for a tail and for a first generation', async () => {
      const { store } = setup()
      await seed(store, 'd-a', 'p-dead', 3)
      const pipeline = {
        state: 'queued' as const, queuedOpId: 'op-1', queuedGeneration: 4, blockedBase: null,
        ownQueued: { opId: 'op-1', textLength: 4, textFingerprint: 'a'.repeat(32), base: { revision: 5, length: 11, fingerprint: 'b'.repeat(32) } },
      }
      const lineage = { createdAt: 1, owner: { runtimeId: 'r-dead', pageInstanceId: 'p-dead', paneId: 'tab-1' }, base: { ...UNKNOWN_BASE }, pipeline }
      const tail = { draftId: 'd-a', kind: 'work-research-note' as const, entityType: 'work' as const, entityId: 'w1', generation: 4, committedGeneration: 3, body: 'tail', lineage }
      expect(await store.applyEmergencyEntry(payload('p-dead'), tail)).toBe('written')
      expect((await store.get('d-a'))?.pipeline).toEqual(pipeline)
      const first = { ...tail, draftId: 'd-first', generation: 1, committedGeneration: 0 }
      expect(await store.applyEmergencyEntry(payload('p-dead'), first)).toBe('created')
      expect((await store.get('d-first'))?.pipeline).toEqual(pipeline)
    })

    it('marks tail-missing when the body could not be held', async () => {
      const { store } = setup()
      await seed(store, 'd-a', 'p-dead', 3)
      const entry = { draftId: 'd-a', kind: 'work-research-note' as const, entityType: 'work' as const, entityId: 'w1', generation: 4, committedGeneration: 3, body: null }
      expect(await store.applyEmergencyEntry(payload('p-dead'), entry)).toBe('tail-missing')
      expect((await store.get('d-a'))?.status).toBe('tail-missing')
      expect(await store.getBody('d-a')).toMatchObject({ generation: 3 })
    })

    it('creates a first-generation lineage from the entry, never inventing a base', async () => {
      const { store } = setup()
      const entry = {
        draftId: 'd-first',
        kind: 'work-research-note' as const,
        entityType: 'work' as const,
        entityId: 'w1',
        generation: 1,
        committedGeneration: 0,
        body: 'first words',
        lineage: { createdAt: 7, owner: { runtimeId: null, pageInstanceId: 'p-dead', paneId: 'tab-2' }, base: { ...UNKNOWN_BASE } },
      }
      expect(await store.applyEmergencyEntry(payload('p-dead'), entry)).toBe('created')
      expect(await store.get('d-first')).toMatchObject({ createdAt: 7, base: UNKNOWN_BASE, owner: { pageInstanceId: 'p-dead', paneId: 'tab-2' } })
    })

    it('forks the tail into its own lineage when the record was adopted, idempotently', async () => {
      const { store } = setup()
      await seed(store, 'd-a', 'p-dead', 3)
      await store.adopt('d-a', 'p-dead', owner('p-live'))
      const entry = { draftId: 'd-a', kind: 'work-research-note' as const, entityType: 'work' as const, entityId: 'w1', generation: 4, committedGeneration: 3, body: 'tail' }
      expect(await store.applyEmergencyEntry(payload('p-dead'), entry)).toBe('forked')
      expect(await store.applyEmergencyEntry(payload('p-dead'), entry)).toBe('noop')
      expect(await store.getBody('d-a')).toMatchObject({ generation: 3, body: 'body one' })
      expect(await store.getBody(forkedDraftId('d-a', 4))).toMatchObject({ body: 'tail' })
    })
  })
})

describe('recovery database probe', () => {
  /** A factory that lists `listed` (or fails, or cannot list) and records every call that could create a database. */
  function probeFactory(listed: (() => Promise<Array<{ name?: string }>>) | null) {
    const calls: string[] = []
    const factory = {
      open(name: string) {
        calls.push('open:' + name)
        throw new Error('the probe must not open a database')
      },
      deleteDatabase(name: string) {
        calls.push('deleteDatabase:' + name)
        throw new Error('the probe must not delete a database')
      },
      ...(listed ? { databases: () => { calls.push('databases'); return listed() } } : {}),
    } as unknown as IDBFactory
    return { factory, calls }
  }

  it('answers true when the scope database is listed, and opens nothing', async () => {
    const { factory, calls } = probeFactory(async () => [{ name: 'prks-local-v2:IN-test.LIB-test.U-test' }, { name: TEST_NAMES.dbName }])
    expect(await recoveryDatabaseExists({ indexedDB: factory, name: TEST_NAMES.dbName })).toBe(true)
    expect(calls).toEqual(['databases'])
  })

  it('answers false when only other databases are listed, and creates none', async () => {
    const other = recoveryNames('IN-test.LIB-test.U-other').dbName
    const { factory, calls } = probeFactory(async () => [{ name: other }, {}])
    expect(await recoveryDatabaseExists({ indexedDB: factory, name: TEST_NAMES.dbName })).toBe(false)
    expect(calls).toEqual(['databases'])
  })

  it('answers null without a factory, without a database list, or when the listing fails', async () => {
    expect(await recoveryDatabaseExists({ indexedDB: null, name: TEST_NAMES.dbName })).toBeNull()
    const unlisted = probeFactory(null)
    expect(await recoveryDatabaseExists({ indexedDB: unlisted.factory, name: TEST_NAMES.dbName })).toBeNull()
    expect(unlisted.calls).toEqual([])
    const failing = probeFactory(async () => {
      throw new Error('listing refused')
    })
    expect(await recoveryDatabaseExists({ indexedDB: failing.factory, name: TEST_NAMES.dbName })).toBeNull()
    expect(failing.calls).toEqual(['databases'])
  })

  it('reads the page factory when none is given', async () => {
    const holder = globalThis as { indexedDB?: IDBFactory }
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    const { factory, calls } = probeFactory(async () => [{ name: TEST_NAMES.dbName }])
    Object.defineProperty(globalThis, 'indexedDB', { value: factory, configurable: true, writable: true })
    try {
      expect(await recoveryDatabaseExists({ name: TEST_NAMES.dbName })).toBe(true)
      expect(calls).toEqual(['databases'])
      delete holder.indexedDB
      expect(await recoveryDatabaseExists({ name: TEST_NAMES.dbName })).toBeNull()
    } finally {
      if (original) Object.defineProperty(globalThis, 'indexedDB', original)
      else delete holder.indexedDB
    }
  })
})
