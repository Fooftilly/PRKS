import { describe, expect, it } from 'vitest'
import { createRecoveryDiagnostics } from './diagnostics'
import { createEditorRecoveryRuntime } from './runtime'
import { LARGE_BODY_CHARS, UNKNOWN_BASE, emergencyKeyOf } from './schema'
import { createRecoveryStore, RecoveryStoreError } from './store'
import { createFakeBrowser, memoryStorage, TEST_EPOCH, TEST_NAMES } from './test-support/fake-env'
import { createFakeIdb, createManualScheduler, settle } from './test-support/fake-idb'

function load(idb: ReturnType<typeof createFakeIdb>, local: ReturnType<typeof memoryStorage>, page: string,
  scheduler = createManualScheduler(), retireWaitMs?: number) {
  const browser = createFakeBrowser()
  return createEditorRecoveryRuntime({
    names: TEST_NAMES,
    epoch: TEST_EPOCH,
    store: { indexedDB: idb.factory },
    identity: { sessionStorage: browser.sessionStorageWith(), locks: null, createChannel: browser.channelFor(page), claimWaitMs: 5 },
    writers: { scheduler, window: null, document: null },
    emergencyStorage: local,
    retireWaitMs,
  })
}

/** A draft another page left behind, written straight to this account's database. */
async function seedDraft(idb: ReturnType<typeof createFakeIdb>, draftId: string, pageInstanceId: string, body: string) {
  const lineage = { kind: 'work-research-note' as const, entityType: 'work' as const, entityId: 'w1',
    owner: { runtimeId: null, pageInstanceId, paneId: 'tab-1', claimedAt: 1 }, base: UNKNOWN_BASE }
  const seed = createRecoveryStore({ indexedDB: idb.factory, name: TEST_NAMES.dbName })
  expect(await seed.writeGeneration({ draftId, pageInstanceId, generation: 1, body, create: lineage })).toBe('ok')
  return seed
}

async function refusedCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'resolved'
  } catch (error) {
    return error instanceof RecoveryStoreError ? error.code : 'other'
  }
}

describe('recovery retires with its browser scope (#629)', () => {
  it('refuses every store operation once retired, also an open still in flight, and removes nothing', async () => {
    const idb = createFakeIdb()
    const store = await seedDraft(idb, 'd-a', 'p-a', 'Text of A')
    store.close()
    // The open below starts before the retirement and completes after it.
    const inFlight = store.listAll()
    store.retire()
    expect(store.isRetired()).toBe(true)
    expect(await refusedCode(inFlight)).toBe('retired')
    expect(await refusedCode(store.getBody('d-a'))).toBe('retired')
    expect(await refusedCode(store.writeGeneration({ draftId: 'd-a', pageInstanceId: 'p-a', generation: 2, body: 'later' }))).toBe('retired')
    expect(await refusedCode(store.discard('d-a'))).toBe('retired')
    // The account signs in again: its draft is there.
    const again = createRecoveryStore({ indexedDB: idb.factory, name: TEST_NAMES.dbName })
    expect(await again.getBody('d-a')).toEqual({ draftId: 'd-a', generation: 1, body: 'Text of A' })
  })

  it('keeps the last typed text in its own scope, then refuses through the runtime, its handles and diagnostics', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const rt = load(idb, local, 'a')
    await rt.start()
    const writer = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w1', paneId: 'tab-1', base: UNKNOWN_BASE })
    writer.edit(1, 'Typed before sign-out')
    const store = rt.store
    const storage = rt.emergencyStorage!
    const diag = createRecoveryDiagnostics(rt)
    const key = emergencyKeyOf(TEST_NAMES, rt.identity.pageInstanceId)

    const retiring = rt.retire()
    // At once: nothing outside the writers' last writes reads this scope.
    expect(rt.isRetired()).toBe(true)
    expect(await refusedCode(store.listAll())).toBe('retired')
    await retiring
    // Finished in this account's own database on the way out, never deleted.
    const own = createRecoveryStore({ indexedDB: idb.factory, name: TEST_NAMES.dbName })
    const kept = await own.listAll()
    expect(kept).toHaveLength(1)
    expect((await own.getBody(kept[0]!.draftId))!.body).toBe('Typed before sign-out')
    own.close()
    // Handles taken before the retirement refuse too.
    expect(await refusedCode(store.listAll())).toBe('retired')
    expect(() => storage.getItem(key)).toThrow()
    expect(() => storage.length).toThrow()
    writer.edit(2, 'Typed after sign-out')
    await settle()
    expect(local.map.get(key) ?? '').not.toContain('Typed after sign-out')
    const inventory = await diag.inventory()
    expect(inventory.drafts).toEqual([])
    expect(inventory.emergency).toEqual([])
    expect(JSON.stringify(inventory)).not.toContain('Typed before sign-out')
    expect(rt.writers.leaveGuardActive()).toBe(false)
    expect(rt.writers.emergencyListenersActive()).toBe(false)

    // The same account on a new page merges and reads it.
    const next = load(idb, local, 'b')
    await next.start()
    const rows = await next.store.listAll()
    expect(rows).toHaveLength(1)
    expect((await next.store.getBody(rows[0]!.draftId))!.body).toBe('Typed before sign-out')
    next.dispose()
  })

  it('finishes the write of a body too large for the emergency key before closing', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const rt = load(idb, local, 'a')
    await rt.start()
    const writer = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w1', paneId: 'tab-1', base: UNKNOWN_BASE })
    const large = 'x'.repeat(LARGE_BODY_CHARS + 1)
    writer.edit(1, large)
    // A read begun before the retirement is refused when it completes.
    const reading = rt.store.listAll()
    const retiring = rt.retire()
    expect(await refusedCode(reading)).toBe('retired')
    await retiring
    expect(rt.store.isRetired()).toBe(true)
    const again = createRecoveryStore({ indexedDB: idb.factory, name: TEST_NAMES.dbName })
    const rows = await again.listAll()
    expect(rows).toHaveLength(1)
    expect((await again.getBody(rows[0]!.draftId))!.body).toBe(large)
  })

  it('keeps a large body it could not commit in time guarded and retried until it commits', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const scheduler = createManualScheduler()
    const rt = load(idb, local, 'a', scheduler, 20)
    await rt.start()
    const writer = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w1', paneId: 'tab-1', base: UNKNOWN_BASE })
    const large = 'y'.repeat(LARGE_BODY_CHARS + 1)
    // Storage refuses every commit while the account signs out.
    idb.failCommits = 1_000_000
    writer.edit(1, large)
    expect(await rt.retire()).toBe('pending')
    // Signed out for everyone else, but the page still holds the only copy and guards it.
    expect(await refusedCode(rt.store.listAll())).toBe('retired')
    expect(rt.writers.leaveGuardActive()).toBe(true)
    expect(rt.writers.writers()).toHaveLength(1)
    expect(await rt.retire()).toBe('pending')
    // Storage recovers: the writer's own retry commits the text, then the scope closes.
    idb.failCommits = 0
    for (let i = 0; i < 20 && rt.writers.writers().length; i++) {
      scheduler.advance(60_000)
      await settle()
    }
    expect(rt.writers.writers()).toEqual([])
    expect(rt.writers.leaveGuardActive()).toBe(false)
    expect(rt.store.isRetired()).toBe(true)
    const again = createRecoveryStore({ indexedDB: idb.factory, name: TEST_NAMES.dbName })
    const rows = await again.listAll()
    expect(rows).toHaveLength(1)
    expect((await again.getBody(rows[0]!.draftId))!.body).toBe(large)
  })

  it('takes no edit, writer or adoption once retiring', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const rt = load(idb, local, 'a')
    await rt.start()
    const retiring = rt.retire()
    const late = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w2', paneId: 'tab-1', base: UNKNOWN_BASE })
    late.edit(1, 'Typed by whoever is next')
    await retiring
    const again = createRecoveryStore({ indexedDB: idb.factory, name: TEST_NAMES.dbName })
    expect(await again.listAll()).toEqual([])
    expect([...local.map.values()].join('')).not.toContain('Typed by whoever is next')
  })

  it('shows nothing of a listing that was still classifying when the account signed out', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const seeded = await seedDraft(idb, 'd-listed', 'p-gone', 'Listed text')
    seeded.close()
    const rt = load(idb, local, 'a')
    await rt.start()
    // The account signs out while the listing waits on an owner's answer.
    const signingOut = Object.create(rt) as typeof rt
    signingOut.classify = async (record) => {
      await rt.retire()
      return rt.classify(record)
    }
    const inventory = await createRecoveryDiagnostics(signingOut).inventory()
    expect(inventory.drafts).toEqual([])
    expect(inventory.storage).toBe('unavailable')
    expect(JSON.stringify(inventory)).not.toContain('d-listed')
  })

  it('settles an adoption begun before the retirement, returns nothing from it, and disposes its writer', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const seeded = await seedDraft(idb, 'd-orphan', 'p-gone', 'Orphan text')
    seeded.close()
    const rt = load(idb, local, 'a')
    await rt.start()
    const record = (await rt.store.get('d-orphan'))!
    // The claim waits on IndexedDB while the account signs out.
    const adopting = rt.writers.adopt(record, { paneId: 'tab-1', sessionKey: 's-1' })
    const first = rt.retire()
    const second = rt.retire()
    expect(second).toBe(first)
    // The registry's own retirement is one promise too, whoever asks.
    expect(rt.writers.retire()).toBe(rt.writers.retire())
    expect(await adopting).toBeNull()
    await first
    expect(rt.writers.writers()).toEqual([])
    const again = createRecoveryStore({ indexedDB: idb.factory, name: TEST_NAMES.dbName })
    expect((await again.getBody('d-orphan'))!.body).toBe('Orphan text')
  })
})

describe('another tab removed every store of this account (#1784)', () => {
  const prefixes = [TEST_NAMES.emergencyPrefix, TEST_NAMES.reservationPrefix, TEST_NAMES.closedPagePrefix,
    TEST_NAMES.supersededPrefix, TEST_NAMES.deletedWorkPrefix]
  const heldKeys = (local: ReturnType<typeof memoryStorage>) =>
    [...local.map.keys()].filter((key) => prefixes.some((prefix) => key.startsWith(prefix)))

  function loadMarked(idb: ReturnType<typeof createFakeIdb>, local: ReturnType<typeof memoryStorage>,
    scheduler: ReturnType<typeof createManualScheduler>, mark: { on: boolean }, page = 'b') {
    const browser = createFakeBrowser()
    return createEditorRecoveryRuntime({
      names: TEST_NAMES,
      epoch: TEST_EPOCH,
      store: { indexedDB: idb.factory },
      identity: { sessionStorage: browser.sessionStorageWith(), locks: null, createChannel: browser.channelFor(page), claimWaitMs: 5 },
      writers: { scheduler, window: null, document: null },
      emergencyStorage: local,
      retireWaitMs: 20,
      removed: () => mark.on,
    })
  }

  /** The other tab's `prksRemoveScopeStores`: the mark first, then every store. */
  async function removeAccount(idb: ReturnType<typeof createFakeIdb>, local: ReturnType<typeof memoryStorage>, mark: { on: boolean }) {
    mark.on = true
    for (const key of heldKeys(local)) local.removeItem(key)
    await new Promise<void>((resolve) => {
      const req = idb.factory.deleteDatabase(TEST_NAMES.dbName)
      req.onsuccess = () => resolve()
    })
  }

  async function retiringWithUncommittedText(idb: ReturnType<typeof createFakeIdb>, rt: ReturnType<typeof loadMarked>) {
    await rt.start()
    const writer = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w1', paneId: 'tab-1', base: UNKNOWN_BASE })
    idb.failCommits = 1_000_000
    writer.edit(1, 'z'.repeat(LARGE_BODY_CHARS + 1))
    expect(await rt.retire()).toBe('pending')
  }

  it('stores nothing again when a write it retries after the removal commits', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const scheduler = createManualScheduler()
    const mark = { on: false }
    const rt = loadMarked(idb, local, scheduler, mark)
    await retiringWithUncommittedText(idb, rt)
    await removeAccount(idb, local, mark)
    idb.failCommits = 0
    for (let i = 0; i < 20; i++) {
      scheduler.advance(60_000)
      await settle()
    }
    expect(idb.has(TEST_NAMES.dbName)).toBe(false)
    expect(heldKeys(local)).toEqual([])
    expect(rt.writers.writers()).toEqual([])
    expect(rt.writers.leaveGuardActive()).toBe(false)
    expect(await rt.retire()).toBe('closed')
  })

  it('stops its writers and the leave guard as soon as it reads the mark', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const scheduler = createManualScheduler()
    const mark = { on: false }
    const rt = loadMarked(idb, local, scheduler, mark)
    await retiringWithUncommittedText(idb, rt)
    expect(rt.checkRemoved()).toBe(false)
    await removeAccount(idb, local, mark)
    expect(rt.checkRemoved()).toBe(true)
    await settle()
    expect(rt.writers.writers()).toEqual([])
    expect(rt.writers.leaveGuardActive()).toBe(false)
    expect(await rt.retire()).toBe('closed')
    expect(await refusedCode(rt.store.listAll())).toBe('retired')
    idb.failCommits = 0
    scheduler.advance(60_000)
    await settle()
    expect(idb.has(TEST_NAMES.dbName)).toBe(false)
  })

  it('takes back a draft that commits as the removal begins', async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const scheduler = createManualScheduler()
    const mark = { on: false }
    const rt = loadMarked(idb, local, scheduler, mark)
    await rt.start()
    const writer = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w1', paneId: 'tab-1', base: UNKNOWN_BASE })
    idb.onCommit = () => {
      mark.on = true
    }
    writer.edit(1, 'Typed as the other tab removed the data')
    await writer.flush().catch(() => undefined)
    await settle()
    expect(idb.rows(TEST_NAMES.dbName, 'drafts')).toEqual([])
    expect(idb.rows(TEST_NAMES.dbName, 'bodies')).toEqual([])
    expect(rt.isRetired()).toBe(true)
    expect(rt.writers.leaveGuardActive()).toBe(false)
  })

  /** A page of the account's later session, whose start already counts the removal, with one saved draft. */
  async function laterSession(idb: ReturnType<typeof createFakeIdb>, local: ReturnType<typeof memoryStorage>,
    scheduler: ReturnType<typeof createManualScheduler>) {
    const later = loadMarked(idb, local, scheduler, { on: false }, 'c')
    await later.start()
    const writer = later.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w2', paneId: 'tab-2', base: UNKNOWN_BASE })
    writer.edit(1, 'Typed in the later session')
    await writer.flush()
    await settle()
    return later
  }

  const bodies = (idb: ReturnType<typeof createFakeIdb>) => idb.rows(TEST_NAMES.dbName, 'bodies').map((row) => row.body)

  it("leaves a later session's drafts when it reads the removal late", async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const scheduler = createManualScheduler()
    const mark = { on: false }
    const rt = loadMarked(idb, local, scheduler, mark)
    await retiringWithUncommittedText(idb, rt)
    await removeAccount(idb, local, mark)
    idb.failCommits = 0
    const later = await laterSession(idb, local, scheduler)
    // The suspended tab resumes.
    expect(rt.checkRemoved()).toBe(true)
    for (let i = 0; i < 5; i++) {
      scheduler.advance(60_000)
      await settle()
    }
    expect(bodies(idb)).toEqual(['Typed in the later session'])
    later.dispose()
  })

  it("takes back only its own draft that commits as the removal begins, never a later session's", async () => {
    const idb = createFakeIdb()
    const local = memoryStorage()
    const scheduler = createManualScheduler()
    const mark = { on: false }
    const rt = loadMarked(idb, local, scheduler, mark)
    await rt.start()
    const writer = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w1', paneId: 'tab-1', base: UNKNOWN_BASE })
    const later = await laterSession(idb, local, scheduler)
    idb.onCommit = () => {
      mark.on = true
    }
    writer.edit(1, 'Typed as the other tab removed the data')
    await writer.flush().catch(() => undefined)
    idb.onCommit = null
    await settle()
    expect(bodies(idb)).toEqual(['Typed in the later session'])
    expect(rt.isRetired()).toBe(true)
    later.dispose()
  })

  it('takes back an emergency copy written as the removal begins', async () => {
    const idb = createFakeIdb()
    const scheduler = createManualScheduler()
    const mark = { on: false }
    const marking = memoryStorage()
    const storage = Object.assign(marking, {
      setItem: (key: string, value: string) => {
        marking.map.set(key, value)
        if (key.startsWith(TEST_NAMES.emergencyPrefix)) mark.on = true
      },
    })
    const rt = loadMarked(idb, storage, scheduler, mark)
    await rt.start()
    const writer = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w1', paneId: 'tab-1', base: UNKNOWN_BASE })
    idb.failCommits = 1_000_000
    writer.edit(1, 'Typed as the other tab removed the data')
    try {
      rt.writers.writeEmergencyNow()
    } catch {
      /* refused once the mark is read */
    }
    await settle()
    expect(mark.on).toBe(true)
    expect([...marking.map.keys()].filter((key) => key.startsWith(TEST_NAMES.emergencyPrefix))).toEqual([])
    expect(rt.writers.leaveGuardActive()).toBe(false)
  })

  it('deletes its own emergency copy written before it could read the removal, and leaves a later page\'s', async () => {
    // Another process's localStorage shows the generation late: the copy written at the sign-out broadcast passes the check.
    const idb = createFakeIdb()
    const scheduler = createManualScheduler()
    const mark = { on: false }
    const local = memoryStorage()
    const rt = loadMarked(idb, local, scheduler, mark)
    await rt.start()
    const writer = rt.writers.openWriter({ kind: 'work-research-note', entityType: 'work', entityId: 'w1', paneId: 'tab-1', base: UNKNOWN_BASE })
    idb.failCommits = 1_000_000
    writer.edit(1, 'Typed before the other tab removed the data')
    rt.writers.writeEmergencyNow()
    const own = (prefix: string) => [...local.map.keys()].filter((key) => key.startsWith(prefix))
    expect(own(TEST_NAMES.emergencyPrefix)).toHaveLength(1)
    expect(own(TEST_NAMES.reservationPrefix)).toHaveLength(1)
    const later = emergencyKeyOf(TEST_NAMES, 'later-page')
    local.setItem(later, 'a later session')

    mark.on = true
    expect(rt.checkRemoved()).toBe(true)
    await settle()
    expect(own(TEST_NAMES.emergencyPrefix)).toEqual([later])
    expect(own(TEST_NAMES.reservationPrefix)).toEqual([])
    expect(rt.writers.leaveGuardActive()).toBe(false)
  })
})
