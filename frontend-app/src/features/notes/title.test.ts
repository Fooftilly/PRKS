import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { NoteRecord } from './records'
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
  save.mockReset().mockResolvedValue(undefined)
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
