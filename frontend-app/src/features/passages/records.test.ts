import { afterEach, describe, expect, it, vi } from 'vitest'
import { canOpenPassagePage, deletePassage, discardRefused, readWorkPassages, refusedOf, saveTitle, showPage, unsettledOf, watchQueue } from './records'
import type { PassageRow } from './model'

const WORK = 'W-1'

function row(extra: Partial<PassageRow> = {}): PassageRow {
  return {
    id: 'PS-1', work_id: WORK, asset_id: 'AS-1', source_state: 'current',
    page_index_start: 0, page_index_end: 0, page_label_start: '', page_label_end: '',
    quote: 'the quoted text', capture_method: 'pdf_text', title: 'Old', revision: 3,
    ...extra,
  }
}

function queue(operations: unknown[] = []): void {
  window.prksSync = { store: { listOperations: async () => operations }, subscribe: () => () => undefined }
}

afterEach(() => {
  delete window.prksSync
  delete window.prksReadWorkPassages
  delete window.prksEffectiveWorkPassages
  delete window.prksSavePassageTitleDurably
  delete window.prksDeletePassageDurably
  delete window.prksShowWorkPdfPage
  delete window.prksOfflineDiscardOperation
})

const capture = {
  opId: 'op-PS-1', quote: '', code: 'SOURCE_CHANGED', pageIndex: 0,
  op: { op_id: 'op-PS-1', operation: 'CREATE_PASSAGE', entity_type: 'passage', entity_id: 'PS-1', local_context: { work_id: 'W-1' } },
}

describe('Passage records', () => {
  it('names the refused captures of the Work with their text and the reason', () => {
    const refused = (id: string, workId: string, status = 'conflict') => ({
      op_id: `op-${id}`, operation: 'CREATE_PASSAGE', entity_type: 'passage', entity_id: id, status,
      payload: { quote: `words of ${id}`, page_index_start: 4 },
      server_result: { code: 'SOURCE_CHANGED' }, local_context: { work_id: workId },
    })
    const title = { ...refused('PS-4', WORK), operation: 'SET_PASSAGE_FIELDS' }
    const first = refused('PS-1', WORK)
    expect(refusedOf([first, refused('PS-2', 'W-2'), refused('PS-3', WORK, 'pending'), title], WORK)).toEqual([
      { opId: 'op-PS-1', quote: 'words of PS-1', code: 'SOURCE_CHANGED', pageIndex: 4, op: first },
    ])
  })

  it('discards a refused capture without a new operation', async () => {
    const order: string[] = []
    const resolveConflict = vi.fn(async () => { order.push('resolve'); return null })
    const changed = vi.fn()
    window.prksSync = { store: { listOperations: async () => [], resolveConflict }, subscribe: () => () => undefined, changed }
    window.prksOfflineDiscardOperation = vi.fn(() => { order.push('discard') })
    await discardRefused(capture)
    expect(window.prksOfflineDiscardOperation).toHaveBeenCalledWith(capture.op)
    expect(resolveConflict).toHaveBeenCalledWith('op-PS-1', false)
    // The runtime drops what the operation stales while the queue still holds it.
    expect(order).toEqual(['discard', 'resolve'])
    // The store tells only other tabs; this tab's queue ribbon hears it from sync.
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('tells sync nothing when the discard fails', async () => {
    const changed = vi.fn()
    const resolveConflict = vi.fn(async () => { throw new Error('gone') })
    window.prksSync = { store: { listOperations: async () => [], resolveConflict }, subscribe: () => () => undefined, changed }
    window.prksOfflineDiscardOperation = vi.fn()
    await expect(discardRefused(capture)).rejects.toThrow('gone')
    expect(changed).not.toHaveBeenCalled()
  })

  it('shows the rows that were read under the operations that wait', async () => {
    const operations = [{ op_id: 'op-1' }]
    queue(operations)
    window.prksReadWorkPassages = vi.fn(async () => ({ value: [row()] }))
    window.prksEffectiveWorkPassages = vi.fn((rows: unknown) => [...(rows as PassageRow[]), row({ id: 'PS-2', pending: true })])
    const read = await readWorkPassages(WORK)
    expect(read.unread).toBe(false)
    expect(read.rows.map((entry) => entry.id)).toEqual(['PS-1', 'PS-2'])
    // A read after an answer must not join a request that started before it.
    expect(window.prksReadWorkPassages).toHaveBeenCalledWith(WORK, { requestPolicy: { dedupe: false } })
    expect(window.prksEffectiveWorkPassages).toHaveBeenCalledWith([row()], operations, WORK)
  })

  it('tells an unreadable queue from an empty one', async () => {
    window.prksSync = {
      store: { listOperations: async () => { throw new Error('IndexedDB closed') } },
      subscribe: () => () => undefined,
    }
    window.prksReadWorkPassages = vi.fn(async () => ({ value: [row()] }))
    window.prksEffectiveWorkPassages = vi.fn((rows: unknown) => rows as PassageRow[])
    expect((await readWorkPassages(WORK)).queueRead).toBe(false)
    queue([])
    expect((await readWorkPassages(WORK)).queueRead).toBe(true)
  })

  it('still shows the captures that wait when the list cannot be read', async () => {
    queue([])
    window.prksReadWorkPassages = vi.fn(async () => {
      throw new Error('offline')
    })
    window.prksEffectiveWorkPassages = vi.fn(() => [row({ id: 'PS-2', pending: true })])
    const read = await readWorkPassages(WORK)
    expect(read.unread).toBe(true)
    expect(read.rows.map((entry) => entry.id)).toEqual(['PS-2'])
    expect(window.prksEffectiveWorkPassages).toHaveBeenCalledWith([], [], WORK)
  })

  it('asks the server nothing about a Work that the server has not recorded yet', async () => {
    const creation = (status: string) => ({ op_id: 'c', operation: 'CREATE_WORK', entity_type: 'work', entity_id: WORK, status })
    window.prksReadWorkPassages = vi.fn(async () => ({ value: [row()] }))
    window.prksEffectiveWorkPassages = vi.fn((rows: unknown) => rows as PassageRow[])
    for (const status of ['pending', 'syncing', 'conflict']) {
      queue([creation(status)])
      const read = await readWorkPassages(WORK)
      expect([read.unread, read.read, read.rows]).toEqual([false, [], []])
    }
    expect(window.prksReadWorkPassages).not.toHaveBeenCalled()
    queue([creation('acknowledged'), { ...creation('pending'), entity_id: 'W-2' }])
    expect((await readWorkPassages(WORK)).rows.map((entry) => entry.id)).toEqual(['PS-1'])
  })

  it('keeps rows already read when only the queue is read again', async () => {
    queue([])
    window.prksReadWorkPassages = vi.fn(async () => ({ value: [row()] }))
    window.prksEffectiveWorkPassages = vi.fn((rows: unknown) => rows as PassageRow[])
    const read = await readWorkPassages(WORK, [row({ id: 'PS-9' })])
    expect(window.prksReadWorkPassages).not.toHaveBeenCalled()
    expect(read.rows.map((entry) => entry.id)).toEqual(['PS-9'])
  })

  it('names the Passage operations of a Work that the server has not answered', () => {
    const op = (op_id: string, status: string, work_id: string, entity_type = 'passage') =>
      ({ op_id, status, entity_type, local_context: { work_id } })
    expect(unsettledOf([op('a', 'pending', WORK), op('b', 'acknowledged', WORK), op('c', 'syncing', 'W-2'),
      op('d', 'pending', WORK, 'work'), op('e', 'conflict', WORK)], WORK)).toEqual(['a'])
  })

  it('saves a title on the title and the revision the row showed', async () => {
    window.prksSavePassageTitleDurably = vi.fn(async () => null)
    await saveTitle('PS-1', 'New', { title: 'Old', revision: 3 }, WORK)
    expect(window.prksSavePassageTitleDurably).toHaveBeenCalledWith('PS-1', 'New', { value: 'Old', revision: 3 }, WORK)
  })

  it('deletes a Passage with the words Diagnostics shows for it', async () => {
    window.prksDeletePassageDurably = vi.fn(async () => null)
    await deletePassage(row({ title: '' }), WORK)
    expect(window.prksDeletePassageDurably).toHaveBeenCalledWith('PS-1', { work_id: WORK, label: 'the quoted text' })
  })

  it('asks the pane that owns the Work for the page', () => {
    const passage = row({ asset_id: 'AS-2', page_index_start: 6, source_sha256: 'hash' })
    expect(showPage('tab-1', 4, WORK, passage)).toBe(false)
    window.prksShowWorkPdfPage = vi.fn(() => true)
    expect(showPage('tab-1', 4, WORK, passage)).toBe(true)
    expect(window.prksShowWorkPdfPage).toHaveBeenCalledWith('tab-1', 4, WORK, 'AS-2', 6,
      { source_sha256: 'hash', base_document_version: undefined })
    const waiting = row({ asset_id: 'AS-2', page_index_start: 6, source_sha256: null, base_document_version: 'doc' })
    showPage('tab-1', 4, WORK, waiting)
    expect(window.prksShowWorkPdfPage).toHaveBeenLastCalledWith('tab-1', 4, WORK, 'AS-2', 6,
      { source_sha256: null, base_document_version: 'doc' })
  })

  it('hears the queue until it is stopped', () => {
    const stop = vi.fn()
    let heard: (() => void) | null = null
    window.prksSync = { subscribe: (listener) => { heard = listener; return stop } }
    const listener = vi.fn()
    const end = watchQueue(listener)
    heard!()
    expect(listener).toHaveBeenCalledTimes(1)
    end()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('asks for a whole read when the server answered a Passage operation, here or in another tab', () => {
    let heard: ((event?: unknown) => void) | null = null
    window.prksSync = { subscribe: (listener) => { heard = listener; return () => undefined } }
    const listener = vi.fn()
    watchQueue(listener)
    const answered = (entity_type: string) => ({ acknowledged: { code: 'ACKNOWLEDGED' }, operation: 'X', op: { entity_type } })
    heard!(answered('passage'))
    heard!({ relayed: answered('passage') })
    heard!(answered('work'))
    heard!({ relayed: answered('work') })
    heard!({ refused: { entity_type: 'passage' } })
    expect(listener.mock.calls.map(([whole]) => whole)).toEqual([true, true, false, false, false])
  })

  it('goes to the page of a linked Passage only when the Work opens its file', () => {
    const place = {
      title: '', quote: 'the quoted text', work_id: WORK, work_title: 'Prisms', asset_id: 'AS-1', asset_primary: true,
      asset_state: 'active' as const, source_sha256: 'hash-1', source_state: 'current' as const,
      page_index_start: 4, page_index_end: 4, page_label_start: '3', page_label_end: '3',
    }
    expect(canOpenPassagePage(place)).toBe(true)
    expect(canOpenPassagePage({ ...place, asset_primary: false })).toBe(false)
  })
})
