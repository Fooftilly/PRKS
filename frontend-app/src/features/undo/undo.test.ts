import '../../../../frontend/js/playlist-state.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChangeStep } from './families'
import { canUndo, hideMessage, message, registerUndo, showChange, showCreated, showMessage, undoLast, valueBefore } from './undo'

interface Row {
  op_id: string
  operation: string
  entity_id: string
  status: string
  payload: Record<string, unknown>
  base_revision?: number
  attempt_count?: number
}

const target = window as unknown as Record<string, unknown>
const NAMES = [
  'prksSync', 'prksDurableOperationsOrNone', 'prksObservedWorkField', 'prksReadWorkTagOptions', 'prksWorkTagBase', 'prksAcknowledgedWorkPlaylist',
  'prksSetWorkPlaylistDurably', 'prksAcknowledgedPlaylistOrder', 'prksReorderPlaylistItemsDurably',
  'prksRepaintAfterUndo', 'prksShowChange', 'prksValueBeforeChange', 'prksWorkPersonRoleBase',
]

interface Write { holds: (rows: readonly Row[]) => boolean; order?: unknown; ordinary?: boolean }

let rows: Row[]
let beforeWrite: (how: Write) => Promise<void>
let writes: unknown[][]
let marked: number
let places: unknown[]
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

/** The status change that operation `op` carries. */
function saved(op: string, work: string, before: string, after: string): ChangeStep {
  return { ...status(work, before, after, 1), saved: [statusRow(op, work, after)] }
}

function answer(op: string, work: string, value: string, revision: number, changed = true) {
  return { acknowledged: { server_revision: revision, changed }, op: statusRow(op, work, value) }
}

beforeEach(() => {
  rows = []
  writes = []
  beforeWrite = async () => undefined
  marked = 0
  places = []
  listeners = new Set()
  fields.clear()
  let next = 0
  target.prksSync = {
    store: {
      asUndo: (write: () => unknown, how: Write) => {
        if (!how.ordinary) marked += 1
        places.push(how.order)
        return beforeWrite(how).then(() => {
          if (!how.holds(rows)) throw Object.assign(new Error('superseded'), { prksLocalStoreCode: 'superseded' })
          return write()
        })
      },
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

describe('another role', () => {
  const role = (name: string, before: string | null, after: string | null): ChangeStep =>
    ({ kind: 'role', id: 'W', part: 'P', role: name, before, after, revision: 1 })
  const change = { text: 'New role', steps: [role('Translator', null, ''), role('Editor', '', null)] }
  let save: (link: { role_type: string }) => Promise<unknown>

  beforeEach(() => {
    target.prksWorkPersonRoleBase = async (_work: string, _person: string, name: string) =>
      ({ state: name === 'Editor' ? null : '', revision: 1 })
    save = async (link) => ({ op_id: `undo-${link.role_type}` })
    const { store } = target.prksSync as { store: Record<string, unknown> }
    store.saveWorkPersonRole = (_work: string, link: { role_type: string; state: unknown }, ...rest: unknown[]) => {
      writes.push([link.role_type, link.state, rest[3]])
      return save(link)
    }
  })

  it('brings the old link back before the new one goes, and the removal waits for it', async () => {
    showChange(change)
    await undoLast()
    expect(writes).toEqual([['Editor', '', null], ['Translator', null, 'undo-Editor']])
  })

  it.each([
    ['refused', { undoRefused: { op_id: 'undo-Editor' } }, [], '1 item was changed somewhere else'],
    ['accepted', { acknowledged: { server_revision: 4, changed: true }, op: { op_id: 'undo-Editor', payload: {} } }, [['Translator', null, null]], 'Undone'],
  ] as const)('takes the new link away only when the old one was not refused: %s', async (_name, answer, after, said) => {
    const waits = save
    save = async (link) => {
      if (link.role_type !== 'Translator' || writes.at(-1)?.[2] === null) return waits(link)
      setTimeout(() => emit(answer))
      throw Object.assign(new Error('gone'), { prksLocalStoreCode: 'prior_unknown' })
    }
    showChange(change)
    await undoLast()
    expect(writes).toEqual([['Editor', '', null], ['Translator', null, 'undo-Editor'], ...after])
    expect(message.text).toContain(said)
  })

  it('names the place that the old link had', async () => {
    const { store } = target.prksSync as { store: Record<string, unknown> }
    const save = vi.fn(async (..._args: unknown[]) => ({ op_id: 'undo' }))
    store.saveWorkPersonRole = save
    showChange({ text: 'Unlinked', steps: [{ ...role('Editor', '', null), before: 'E. D.', place: 2 }] })
    await undoLast()
    expect(save.mock.calls[0]?.[1]).toEqual({ person_id: 'P', role_type: 'Editor', state: 'E. D.', order_index: 2 })
  })

  it('takes the place of a link that still waits, before an unlink cancels it', async () => {
    target.prksDurableOperationsOrNone = async () => [{ op_id: 'op-1', operation: 'ADD_WORK_PERSON_ROLE', entity_id: 'W',
      status: 'pending', payload: { person_id: 'P', role_type: 'Editor', credit_name: '', order_index: 0 } }]
    expect(await valueBefore(role('Editor', null, null), null)).toEqual({ before: '', waiting: true, place: 0 })
  })

  it('keeps the new link when the old one cannot come back, and tries both again', async () => {
    const works = save
    save = async () => { throw new Error('no storage') }
    showChange(change)
    await undoLast()
    expect(writes).toEqual([['Editor', '', null]])
    expect(canUndo()).toBe(true)

    save = works
    writes = []
    await undoLast()
    expect(writes).toEqual([['Editor', '', null], ['Translator', null, 'undo-Editor']])
  })
})

it('undoes only the last change', async () => {
  showChange({ text: 'first', steps: [status('A', 'Paused', 'Planned', 1)] })
  showChange({ text: 'second', steps: [status('B', 'Paused', 'Planned', 1)] })
  await undoLast()
  await undoLast()
  expect(writes.map(([id]) => id)).toEqual(['B'])
})

it('keeps a value that a later change set', async () => {
  rows = [statusRow('newer', 'A', 'Completed'), statusRow('again', 'B', 'Planned'), statusRow('own-c', 'C', 'Paused')]
  showChange({ text: 'three', steps: [
    saved('own-a', 'A', 'Paused', 'Planned'), status('B', 'Paused', 'Planned', 2), saved('own-c', 'C', 'Not Started', 'Planned'),
  ] })
  await undoLast()
  expect(writes).toEqual([])
  expect(message.text).toBe('3 items were changed somewhere else and stay as they are')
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
  expect(await valueBefore({ kind: 'status', id: 'A' }, 'Not Started')).toEqual({ before: 'Planned', waiting: true })
  expect(await valueBefore({ kind: 'status', id: 'B' }, 'Not Started')).toEqual({ before: 'Not Started', waiting: false })
  showChange({ text: 'one', steps: [saved('own', 'A', 'Not Started', 'Planned')] })
  await undoLast()
  expect(writes).toEqual([['A', { status: 'Not Started' }, { status: { value: 'Not Started', revision: 3 } }]])
})

it('keeps an earlier waiting change as an ordinary one', async () => {
  rows = [statusRow('own', 'A', 'Planned')]
  fields.set('A', { value: 'Not Started', revision: 3 })
  showChange({ text: 'one', steps: [{ ...saved('own', 'A', 'Paused', 'Planned'), waiting: true }] })
  await undoLast()
  expect(writes).toEqual([['A', { status: 'Paused' }, { status: { value: 'Not Started', revision: 3 } }]])
  expect(marked).toBe(0)
})

it('only cancels a waiting change when the server has a newer value', async () => {
  rows = [{ ...statusRow('own', 'A', 'Planned'), base_revision: 3 }]
  fields.set('A', { value: 'Completed', revision: 5 })
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  await undoLast()
  expect(writes).toEqual([['A', { status: 'Completed' }, { status: { value: 'Completed', revision: 5 } }]])
  expect(message.text).toBe('1 item was changed somewhere else and stays as it is')
})

it('waits for the answer when the newer value of the server is the change itself', async () => {
  rows = [{ ...statusRow('own', 'A', 'Planned'), base_revision: 3, attempt_count: 1 }]
  fields.set('A', { value: 'Planned', revision: 4 })
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  const undone = undoLast()
  await vi.waitFor(() => expect(listeners.size).toBe(2))
  expect(writes).toEqual([])
  rows = []
  emit(answer('own', 'A', 'Planned', 4))
  await undone
  expect(writes).toEqual([['A', { status: 'Paused' }, { status: { value: 'Planned', revision: 4 } }]])
  expect(message.text).toBe('Undone: one')
})

it('brings an earlier waiting change back on the base it was made on', async () => {
  rows = [{ ...statusRow('own', 'A', 'Planned'), base_revision: 3 }]
  fields.set('A', { value: 'Completed', revision: 5 })
  showChange({ text: 'one', steps: [{ ...saved('own', 'A', 'Paused', 'Planned'), waiting: true }] })
  await undoLast()
  expect(writes).toEqual([['A', { status: 'Paused' }, { status: { value: 'Completed', revision: 3 } }]])
  expect(marked).toBe(0)
})

it('brings back as an ordinary change what the last change took out of the queue', async () => {
  showChange({ text: 'one', steps: [{ ...status('A', 'Planned', 'Paused', 3), waiting: true, saved: [] }] })
  await undoLast()
  expect(writes).toEqual([['A', { status: 'Planned' }, { status: { value: 'Paused', revision: 3 } }]])
  expect(marked).toBe(0)
})

it('leaves a change that another tab puts in the queue while the undo reads', async () => {
  rows = [statusRow('own', 'A', 'Planned')]
  fields.set('A', { value: 'Paused', revision: 3 })
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  beforeWrite = async () => { rows = [statusRow('newer', 'A', 'Completed')] }
  await undoLast()
  expect(writes).toEqual([])
  expect(message.text).toBe('1 item was changed somewhere else and stays as it is')
})

it('stops waiting for a change that another tab took out of the queue', async () => {
  vi.useFakeTimers()
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  const undone = undoLast()
  await vi.advanceTimersByTimeAsync(3_000)
  await undone
  expect(writes).toEqual([])
  expect(message.text).toBe('1 item was changed somewhere else and stays as it is')
})

it('can still undo the last change after many other changes were saved', async () => {
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  emit(answer('own', 'A', 'Planned', 6))
  for (let index = 0; index < 1100; index += 1) emit(answer(`other-${index}`, 'B', 'Planned', index))
  await undoLast()
  expect(writes).toEqual([['A', { status: 'Paused' }, { status: { value: 'Planned', revision: 6 } }]])
  expect(message.text).toBe('Undone: one')
})

it('waits for a save that is being sent', async () => {
  const store = (target.prksSync as { store: Record<string, unknown> }).store
  const save = store.saveWorkMetadataFields as (...args: unknown[]) => Promise<unknown>
  let busy = true
  store.saveWorkMetadataFields = async (...args: unknown[]) => {
    if (busy) throw Object.assign(new Error('busy'), { prksLocalStoreCode: 'scope_busy' })
    return save(...args)
  }
  showChange({ text: 'one', steps: [status('A', 'Paused', 'Planned', 5)] })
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
  rows = [statusRow('own', 'B', 'Planned')]
  showChange({ text: 'two', steps: [status('A', 'Paused', 'Planned', 5), saved('own', 'B', 'Paused', 'Planned')] })
  await undoLast()
  expect(message).toMatchObject({
    undoable: true, text: 'two', note: 'Undo is not ready offline for this change. Try again when PRKS is connected',
  })
  fields.set('B', { value: 'Paused', revision: 2 })
  await undoLast()
  expect(writes.map(([id]) => id)).toEqual(['A', 'B'])
})

it.each(['before', 'after'])('counts what the server refused %s the second try', async (when) => {
  rows = [statusRow('own', 'B', 'Planned')]
  showChange({ text: 'two', steps: [status('A', 'Paused', 'Planned', 5), saved('own', 'B', 'Paused', 'Planned')] })
  await undoLast()
  const refuse = () => emit({ undoRefused: { op_id: 'undo-1' } })
  if (when === 'before') refuse()
  fields.set('B', { value: 'Paused', revision: 2 })
  await undoLast()
  if (when === 'after') refuse()
  expect(message.text).toBe('1 item was changed somewhere else and stays as it is')
})

it('takes back its own change, not an equal one that came later', async () => {
  emit(answer('own-a', 'A', 'Planned', 4))
  emit({ relayed: answer('own-b', 'B', 'Planned', 6) })
  emit({ relayed: answer('later', 'A', 'Completed', 5) })
  emit({ relayed: answer('later-2', 'A', 'Planned', 6) })
  showChange({ text: 'two', steps: [saved('own-a', 'A', 'Paused', 'Planned'), saved('own-b', 'B', 'Paused', 'Planned')] })
  await undoLast()
  expect(writes).toEqual([
    ['A', { status: 'Paused' }, { status: { value: 'Planned', revision: 4 } }],
    ['B', { status: 'Paused' }, { status: { value: 'Planned', revision: 6 } }],
  ])
})

it('leaves the equal change of another device', async () => {
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  emit(answer('own', 'A', 'Planned', 4, false))
  await undoLast()
  expect(writes).toEqual([])
  expect(message.text).toBe('1 item was changed somewhere else and stays as it is')
})

it('says that a new link stays when the server kept it', async () => {
  showChange({ text: 'one', steps: [status('A', 'Paused', 'Planned', 5)] })
  await undoLast()
  expect(message.text).toBe('Undone: one')
  emit({ relayed: { acknowledged: { changed: false, link_kept: true }, op: { op_id: 'undo-1', operation: 'DELETE_PROJECT_LINK', payload: {} } } })
  expect(message.text).toBe('1 item was changed somewhere else and stays as it is')
})

it('waits for the answer to a change that left the queue', async () => {
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  const undone = undoLast()
  await vi.waitFor(() => expect(listeners.size).toBe(2))
  emit(answer('own', 'A', 'Planned', 4))
  await undone
  expect(writes).toEqual([['A', { status: 'Paused' }, { status: { value: 'Planned', revision: 4 } }]])
})

it('tries again when the change is sent while its base is read', async () => {
  rows = [statusRow('own', 'A', 'Planned')]
  target.prksObservedWorkField = async () => {
    rows = []
    setTimeout(() => emit(answer('own', 'A', 'Planned', 4)))
    return null
  }
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  await undoLast()
  expect(writes).toEqual([['A', { status: 'Paused' }, { status: { value: 'Planned', revision: 4 } }]])
})

it('leads to what was made while an undo ran', async () => {
  showChange({ text: 'one', steps: [status('A', 'Paused', 'Planned', 5)] })
  const undone = undoLast()
  const open = { label: 'Open folder', href: '#/folders/F-1', tabId: 'tab-2' }
  showCreated('Folder Ethics created', 'Ethics', open)
  expect(message).toMatchObject({ busy: true, open: null })
  await undone
  expect(message).toMatchObject({ text: 'Undone: one', note: 'Folder Ethics created', open })
  showChange({ text: 'two', steps: [status('A', 'Paused', 'Planned', 7)] })
  expect(message.open).toBeNull()
})

it('shows a problem that came while an undo ran with its result', async () => {
  showChange({ text: 'one', steps: [status('A', 'Paused', 'Planned', 5)] })
  const undone = undoLast()
  showMessage('Not saved')
  await undone
  expect(message).toMatchObject({ text: 'Undone: one', note: 'Not saved' })
})

it('offers a change made while an undo waits', async () => {
  showChange({ text: 'one', steps: [saved('own', 'A', 'Paused', 'Planned')] })
  const undone = undoLast()
  await vi.waitFor(() => expect(listeners.size).toBe(2))
  showChange({ text: 'newer', steps: [status('B', 'Paused', 'Planned', 3)] })
  expect(message.text).toBe('one')
  emit(answer('own', 'A', 'Planned', 4))
  await undone
  expect(message).toMatchObject({ text: 'newer', undoable: true })
  await undoLast()
  expect(writes.map(([id]) => id)).toEqual(['A', 'B'])
})

it('paints the pages again when the server has the whole undo', async () => {
  showChange({ text: 'two', steps: [status('A', 'Paused', 'Planned', 1), status('B', 'Paused', 'Planned', 1)] })
  await undoLast()
  const repaint = vi.mocked(target.prksRepaintAfterUndo as () => void)
  repaint.mockClear()
  emit(answer('undo-1', 'A', 'Paused', 2))
  expect(repaint).not.toHaveBeenCalled()
  emit(answer('undo-2', 'B', 'Paused', 2))
  expect(repaint).toHaveBeenCalledOnce()
})

describe('a file that comes back to a playlist', () => {
  const back = (order?: unknown, changed = true) => ({
    acknowledged: { server_revision: 9, changed },
    op: { ...row('back', 'SET_WORK_PLAYLIST', 'B', { playlist_id: 'P' }), local_context: { undo: true, order } },
  })
  const placed = vi.fn()

  beforeEach(() => {
    placed.mockReset()
    target.prksSetWorkPlaylistDurably = async () => ({ op_id: 'back' })
    target.prksAcknowledgedPlaylistOrder = async () => ({ work_ids: ['C', 'A', 'D', 'B'], revision: 8 })
    target.prksReorderPlaylistItemsDurably = placed
  })

  it('takes the files around it along with the undo', async () => {
    const order = Array.from({ length: 60 }, (_, i) => `W${i}`)
    showChange({ text: 'removed', steps: [{ kind: 'playlist', id: 'W30', before: 'P', after: '', revision: 2, order }] })
    await undoLast()
    expect(places).toEqual([order.slice(10, 51)])
  })

  it('gets its old place when the server has it, also after a reload', async () => {
    emit(back(['A', 'B', 'C']))
    await vi.waitFor(() => expect(placed).toHaveBeenCalledWith('P', ['C', 'A', 'B', 'D'],
      { work_ids: ['C', 'A', 'D', 'B'], revision: 8 }))
  })

  it('is moved only by the tab that sent the undo', async () => {
    emit({ relayed: back(['A', 'B', 'C']) })
    emit(back())
    await new Promise((resolve) => setTimeout(resolve))
    expect(placed).not.toHaveBeenCalled()
  })

  it('keeps the place that another device gave it', async () => {
    emit(back(['A', 'B', 'C'], false))
    await new Promise((resolve) => setTimeout(resolve))
    expect(placed).not.toHaveBeenCalled()
  })

  it('leaves a newer order that still waits', async () => {
    rows = [row('drag', 'REORDER_PLAYLIST_ITEMS', 'P', { work_ids: ['C', 'A', 'B'] })]
    emit(back(['A', 'B', 'C']))
    await new Promise((resolve) => setTimeout(resolve))
    expect(placed).not.toHaveBeenCalled()
  })

  it('says so when it stays at the end', async () => {
    target.prksAcknowledgedPlaylistOrder = async () => null
    emit(back(['A', 'B', 'C']))
    await vi.waitFor(() => expect(message.text).toBe('The file is back in its playlist, but at the end'))
  })
})
