import { QueryClient } from '@tanstack/vue-query'
import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { refreshNoteOperations, watchNotes, type NoteRecord } from './records'
import { useNoteTitle } from './title'

const save = vi.fn()
let count = 0
let scope: ReturnType<typeof effectScope>

/** The title field of a Note that no test before it used. */
function field() {
  const id = `N-${++count}`
  const note = ref({ id, title: 'Tides', title_revision: 4 } as NoteRecord)
  return { id, note, ...scope.run(() => useNoteTitle(note, ref('Tides')))! }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  save.mockReset().mockResolvedValue(null)
  window.prksSaveNoteTitleDurably = save
  scope = effectScope()
})
afterEach(() => {
  scope.stop()
  delete window.prksSaveNoteTitleDurably
  vi.useRealTimers()
})

it('saves once after a pause, from the title that the typing started on', async () => {
  const title = field()
  title.type('W')
  await vi.advanceTimersByTimeAsync(300)
  title.type('Winds')
  expect(title.shown.value).toBe('Winds')
  await vi.advanceTimersByTimeAsync(600)
  expect(save.mock.calls).toEqual([[title.id, 'Winds', { value: 'Tides', revision: 4 }]])
})

it('saves at once when the field is left', async () => {
  const title = field()
  title.type('Winds')
  title.finish()
  await nextTick()
  expect(save).toHaveBeenCalledOnce()
})

it('saves what was typed during a save', async () => {
  const title = field()
  let done = () => {}
  save.mockImplementationOnce(() => new Promise<void>((resolve) => { done = resolve }))
  title.type('One')
  title.finish()
  title.type('Two')
  done()
  await vi.advanceTimersByTimeAsync(600)
  expect(save.mock.calls.map(([, value]) => value)).toEqual(['One', 'Two'])
})

it('waits for the title that is on its way, without a message', async () => {
  const title = field()
  save.mockRejectedValueOnce(Object.assign(new Error('busy'), { prksLocalStoreCode: 'scope_busy' }))
  title.type('Winds')
  title.finish()
  await vi.advanceTimersByTimeAsync(0)
  expect(title.error.value).toBe('')
  await vi.advanceTimersByTimeAsync(500)
  expect(save).toHaveBeenCalledTimes(2)
})

it.each([
  ['its own save', 'OP-1', { value: 'Winds', revision: 5 }],
  ['a save of another device', 'OP-9', { value: 'Tides', revision: 4 }],
])('starts the next save from the title of %s only when it was its own', async (_what, opId, base) => {
  let hear: (event: unknown) => void = () => {}
  window.prksSync = { subscribe: (heard) => { hear = heard as typeof hear; return () => {} } }
  watchNotes(new QueryClient())
  const title = field()
  save.mockResolvedValueOnce({ op_id: 'OP-1' })
  title.type('Winds')
  title.finish()
  await vi.advanceTimersByTimeAsync(0)
  save.mockRejectedValueOnce(Object.assign(new Error('busy'), { prksLocalStoreCode: 'scope_busy' }))
  title.type('Tides')
  title.finish()
  await vi.advanceTimersByTimeAsync(0)
  hear({ acknowledged: { server_revision: 5 }, op: { op_id: opId, operation: 'SET_NOTE_FIELD', entity_type: 'note',
    entity_id: title.id, status: 'acknowledged', payload: { field: 'title', value: 'Winds' } } })
  await vi.advanceTimersByTimeAsync(500)
  expect(save.mock.lastCall).toEqual([title.id, 'Tides', base])
  delete window.prksSync
})

it('keeps the typed title and says why when this device cannot hold it', async () => {
  const title = field()
  save.mockRejectedValueOnce(new Error('Storage is full'))
  title.type('Winds')
  title.finish()
  await vi.advanceTimersByTimeAsync(0)
  expect(title.error.value).toBe('Storage is full')
  expect(title.shown.value).toBe('Winds')
  title.type('Winds!')
  await vi.advanceTimersByTimeAsync(600)
  expect(title.error.value).toBe('')
})

it('starts from the title in the field, not from a rename that it does not show', async () => {
  const title = field()
  title.type('Winds')
  await vi.advanceTimersByTimeAsync(600)
  title.note.value = { ...title.note.value, title: 'Renamed elsewhere', title_revision: 9 }
  expect(title.shown.value).toBe('Winds')
  title.type('Winds!')
  await vi.advanceTimersByTimeAsync(600)
  expect(save.mock.lastCall).toEqual([title.id, 'Winds!', { value: 'Tides', revision: 4 }])
  title.finish()
  title.type('Rain')
  title.finish()
  expect(save.mock.lastCall).toEqual([title.id, 'Rain', { value: 'Renamed elsewhere', revision: 9 }])
})

describe('a title that this device still sends', () => {
  let hear: (event: unknown) => void = () => {}
  /** A page that opens again while its title waits, and the server has another one by now. */
  async function reopened(server: { title: string; title_revision: number }) {
    const title = field()
    title.note.value = { ...title.note.value, ...server }
    const op = { op_id: 'OP-1', operation: 'SET_NOTE_FIELD', entity_type: 'note', entity_id: title.id, status: 'pending',
      base_revision: 4, payload: { field: 'title', value: 'Winds' } }
    window.prksSync = { subscribe: (heard) => { hear = heard as typeof hear; return () => {} } }
    window.prksNoteOperations = async () => [op]
    watchNotes(new QueryClient())
    await refreshNoteOperations()
    return { title, op }
  }
  afterEach(async () => {
    window.prksNoteOperations = async () => []
    await refreshNoteOperations()
    delete window.prksNoteOperations
    delete window.prksSync
  })
  const change = async (title: ReturnType<typeof field>, value: string) => {
    title.type(value)
    title.finish()
    await vi.advanceTimersByTimeAsync(0)
    return save.mock.lastCall
  }

  it('keeps its own base, so that a rename of another device is not lost', async () => {
    const { title } = await reopened({ title: 'Renamed elsewhere', title_revision: 9 })
    expect(await change(title, 'Winds!')).toEqual([title.id, 'Winds!', { value: null, revision: 4 }])
  })

  it('can be taken back to the title of the server', async () => {
    const { title } = await reopened({ title: 'Tides', title_revision: 4 })
    expect(await change(title, 'Tides')).toEqual([title.id, 'Tides', { value: 'Tides', revision: 4 }])
  })

  it('is the base of the next change once the server took it', async () => {
    const { title, op } = await reopened({ title: 'Tides', title_revision: 4 })
    title.type('Winds!')
    hear({ acknowledged: { server_revision: 5 }, op: { ...op, status: 'acknowledged' } })
    title.note.value = { ...title.note.value, title: 'Winds', title_revision: 5 }
    await vi.advanceTimersByTimeAsync(600)
    expect(save.mock.lastCall).toEqual([title.id, 'Winds!', { value: 'Winds', revision: 5 }])
    title.finish()
    expect(await change(title, 'Rain')).toEqual([title.id, 'Rain', { value: 'Winds', revision: 5 }])
  })
})

it('is one title in two panes of the same Note', async () => {
  const one = field()
  const other = scope.run(() => useNoteTitle(one.note, ref('Tides')))!
  one.type('Pane A')
  expect(other.shown.value).toBe('Pane A')
  other.type('Pane A and B')
  expect(one.shown.value).toBe('Pane A and B')
  one.finish()
  await nextTick()
  expect(save).toHaveBeenCalledExactlyOnceWith(one.id, 'Pane A and B', { value: 'Tides', revision: 4 })
})
