import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChangeStep } from './families'
import { canUndo, hideMessage, message, registerUndo, showChange, undoLast, valueBefore } from './undo'

interface Row {
  op_id: string
  operation: string
  entity_id: string
  status: string
  payload: Record<string, unknown>
}

const target = window as unknown as Record<string, unknown>
const NAMES = [
  'prksSync', 'prksDurableOperationsOrNone', 'prksObservedWorkField', 'prksReadWorkTagOptions', 'prksWorkTagBase', 'prksAcknowledgedWorkPlaylist',
  'prksSetWorkPlaylistDurably', 'prksAcknowledgedPlaylistOrder', 'prksReorderPlaylistItemsDurably',
  'prksRepaintAfterUndo', 'prksShowChange', 'prksValueBeforeChange',
]

let rows: Row[]
let writes: unknown[][]
let marked: number
let listeners: Set<(event?: unknown) => void>
let stop: () => void
const fields = new Map<string, { value: string; revision: number }>()

function emit(event?: unknown): void {
  for (const listener of [...listeners]) listener(event)
}

function row(id: string, operation: string, entity: string, payload: Record<string, unknown>): Row {
  return { op_id: id, operation, entity_id: entity, status: 'pending', payload }
}

function statusRow(id: string, work: string, value: string): Row {
  return row(id, 'SET_WORK_METADATA_FIELD', work, { field: 'status', value })
}

function status(id: string, before: string, after: string, revision?: number): ChangeStep {
  return { kind: 'status', id, before, after, revision }
}

beforeEach(() => {
  rows = []
  writes = []
  marked = 0
  listeners = new Set()
  fields.clear()
  let next = 0
  target.prksSync = {
    store: {
      asUndo: (write: () => unknown) => { marked += 1; return write() },
      saveWorkMetadataFields: async (id: string, values: unknown, observed: unknown) => {
        writes.push([id, values, observed])
        next += 1
        return [{ op_id: `undo-${next}` }]
      },
    },
    subscribe: (listener: (event?: unknown) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    changed: vi.fn(),
  }
  target.prksDurableOperationsOrNone = async () => rows
  target.prksObservedWorkField = async (id: string) => fields.get(id)
  target.prksRepaintAfterUndo = vi.fn()
  stop = registerUndo(window)
})

afterEach(() => {
  stop()
  vi.useRealTimers()
  for (const name of NAMES) Reflect.deleteProperty(target, name)
})

it('gives every file its own earlier value with one Undo', async () => {
  showChange({ text: '2 files are now Planned', target: 'Planned', steps: [
    status('A', 'Not Started', 'Planned', 4), status('B', 'Paused', 'Planned', 7),
  ] })
  expect(message).toMatchObject({ text: '2 files are now Planned', target: 'Planned', undoable: true })

  await undoLast()

  expect(writes).toEqual([
    ['A', { status: 'Not Started' }, { status: { value: 'Planned', revision: 4 } }],
    ['B', { status: 'Paused' }, { status: { value: 'Planned', revision: 7 } }],
  ])
  expect(marked).toBe(2)
  expect(message).toMatchObject({ text: 'Undone: 2 files are now Planned', undoable: false })
  expect(canUndo()).toBe(false)
})

it('offers nothing for a change that changed nothing', () => {
  showChange({ text: 'same', steps: [status('A', 'Paused', 'Paused')] })
  expect(message.text).toBe('')
  expect(canUndo()).toBe(false)
})

it('undoes only the last change', async () => {
  showChange({ text: 'first', steps: [status('A', 'Paused', 'Planned', 1)] })
  showChange({ text: 'second', steps: [status('B', 'Paused', 'Planned', 1)] })
  await undoLast()
  await undoLast()
  expect(writes.map(([id]) => id)).toEqual(['B'])
})

it('keeps a value that is newer than the change', async () => {
  fields.set('A', { value: 'Completed', revision: 9 })
  fields.set('B', { value: 'Planned', revision: 3 })
  rows = [statusRow('newer', 'C', 'Paused')]
  showChange({ text: 'three', steps: [
    status('A', 'Paused', 'Planned'), status('B', 'Paused', 'Planned'), status('C', 'Not Started', 'Planned', 2),
  ] })
  await undoLast()
  expect(writes.map(([id]) => id)).toEqual(['B'])
  expect(message.text).toBe('2 items were changed somewhere else and stay as they are')
})

it('says so when the server refuses one file later', async () => {
  showChange({ text: 'two', steps: [status('A', 'Paused', 'Planned', 1), status('B', 'Paused', 'Planned', 1)] })
  await undoLast()
  emit({ undoRefused: { op_id: 'other' } })
  expect(message.text).toBe('Undone: two')
  emit({ undoRefused: { op_id: 'undo-2' } })
  expect(message.text).toBe('1 item was changed somewhere else and stays as it is')
})

it('undoes a change that still waits in the queue', async () => {
  rows = [statusRow('own', 'A', 'Planned')]
  fields.set('A', { value: 'Not Started', revision: 3 })
  expect(await valueBefore({ kind: 'status', id: 'A' }, 'Not Started')).toBe('Planned')
  expect(await valueBefore({ kind: 'status', id: 'B' }, 'Not Started')).toBe('Not Started')
  showChange({ text: 'one', steps: [status('A', 'Not Started', 'Planned')] })
  await undoLast()
  expect(writes).toEqual([['A', { status: 'Not Started' }, { status: { value: 'Not Started', revision: 3 } }]])
})

it('waits for a save that is being sent', async () => {
  const store = (target.prksSync as { store: Record<string, unknown> }).store
  const save = store.saveWorkMetadataFields as (...args: unknown[]) => Promise<unknown>
  let busy = true
  store.saveWorkMetadataFields = async (...args: unknown[]) => {
    if (busy) throw Object.assign(new Error('busy'), { prksLocalStoreCode: 'scope_busy' })
    return save(...args)
  }
  fields.set('A', { value: 'Planned', revision: 5 })
  showChange({ text: 'one', steps: [status('A', 'Paused', 'Planned')] })
  const undone = undoLast()
  await vi.waitFor(() => expect(listeners.size).toBe(2))
  expect(message.busy).toBe(true)
  hideMessage()
  expect(message).toMatchObject({ text: 'one', undoable: true })
  busy = false
  emit()
  await undone
  expect(writes).toHaveLength(1)
  expect(message.text).toBe('Undone: one')
})

it('keeps Undo for what this device cannot undo now', async () => {
  fields.set('A', { value: 'Planned', revision: 5 })
  showChange({ text: 'two', steps: [status('A', 'Paused', 'Planned'), status('B', 'Paused', 'Planned')] })
  await undoLast()
  expect(message).toMatchObject({
    undoable: true, text: 'two', note: 'Undo is not ready offline for this change. Try again when PRKS is connected',
  })
  fields.set('B', { value: 'Planned', revision: 2 })
  await undoLast()
  expect(writes.map(([id]) => id)).toEqual(['A', 'B'])
})

it('takes back its own change, not an equal one that came later', async () => {
  fields.set('A', { value: 'Planned', revision: 9 })
  const ack = (id: string, value: string, revision: number) =>
    ({ acknowledged: { server_revision: revision }, op: statusRow('own', id, value) })
  emit(ack('A', 'Planned', 4))
  emit({ relayed: ack('B', 'Planned', 6) })
  showChange({ text: 'two', steps: [status('A', 'Paused', 'Planned'), status('B', 'Paused', 'Planned')] })
  await undoLast()
  expect(writes).toEqual([
    ['A', { status: 'Paused' }, { status: { value: 'Planned', revision: 4 } }],
    ['B', { status: 'Paused' }, { status: { value: 'Planned', revision: 6 } }],
  ])
})

it('gives a file its old place in the playlist back', async () => {
  const placed = vi.fn()
  target.prksAcknowledgedWorkPlaylist = async () => ({ playlist_id: '', revision: 2 })
  target.prksSetWorkPlaylistDurably = async () => ({ op_id: 'back' })
  target.prksAcknowledgedPlaylistOrder = async () => ({ work_ids: ['C', 'A', 'D', 'B'], revision: 8 })
  target.prksReorderPlaylistItemsDurably = placed
  showChange({ text: 'removed', steps: [{ kind: 'playlist', id: 'B', before: 'P', after: '', order: ['A', 'B', 'C'] }] })
  await undoLast()
  expect(placed).not.toHaveBeenCalled()
  emit({ acknowledged: true, op: { op_id: 'back' } })
  await vi.waitFor(() => expect(placed).toHaveBeenCalledWith('P', ['C', 'A', 'B', 'D'],
    { work_ids: ['C', 'A', 'D', 'B'], revision: 8 }))
})
