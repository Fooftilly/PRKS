import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import NoteExport from './NoteExport.vue'
import { checkNote, saveNote, type CheckedNote } from './save'

vi.mock('./save', async (original) => ({ ...await original<typeof import('./save')>(), checkNote: vi.fn(), saveNote: vi.fn(async () => 0) }))
vi.mock('../citations/styles', async (original) => ({ ...await original<typeof import('../citations/styles')>(), loadImportedStyles: async () => {} }))

const SOURCE = { title: 'A', style: 'ieee', text: 'x', link: () => ({ text: '' }) }
const checkedNote = {
  source: SOURCE,
  references: { items: new Map([['W-1', { id: 'W-1', type: 'book' }]]), incomplete: [{ id: 'W-1', title: '', missing: ['year'] }], countedPages: [] },
} as unknown as CheckedNote

async function open(text = 'x') {
  const panel = mount(NoteExport, { props: { source: () => ({ ...SOURCE, text }) }, attachTo: document.body })
  await panel.find('[popover]').trigger('toggle', { newState: 'open' })
  await flushPromises()
  return panel
}
afterEach(() => { vi.clearAllMocks(); document.body.innerHTML = '' })

it('starts with the style of the file, names the gaps before saving, and saves the choices', async () => {
  vi.mocked(checkNote).mockResolvedValue(checkedNote)
  const panel = await open()
  expect((panel.get('select').element as HTMLSelectElement).value).toBe('ieee')
  expect(panel.text()).toContain('File without a title: no year')
  expect(saveNote).not.toHaveBeenCalled()
  await panel.get('input[value=odt]').setValue()
  await panel.get('select').setValue('apa')
  await panel.get('input[type=checkbox]').setValue(false)
  vi.mocked(saveNote).mockResolvedValueOnce(2)
  await panel.get('form').trigger('submit')
  await flushPromises()
  expect(saveNote).toHaveBeenCalledWith(checkedNote, { format: 'odt', style: 'apa', bibliography: false }, expect.any(AbortSignal))
  expect(panel.text()).toContain('Saved without 2 pictures')
})

it('says that citations need a connection, and saves nothing', async () => {
  vi.mocked(checkNote).mockRejectedValue(new TypeError('Failed to fetch'))
  const panel = await open()
  await panel.get('form').trigger('submit')
  await flushPromises()
  expect(panel.text()).toContain('PRKS does not answer')
  expect(saveNote).not.toHaveBeenCalled()
})

it('saves no empty note', async () => {
  const panel = await open('  ')
  expect(panel.text()).toContain('There is no text yet.')
  expect(checkNote).not.toHaveBeenCalled()
})

it('stops a save when the panel closes', async () => {
  vi.mocked(checkNote).mockResolvedValue(checkedNote)
  let signal: AbortSignal | undefined
  vi.mocked(saveNote).mockImplementationOnce((_note, _choices, given) => { signal = given; return new Promise(() => {}) })
  const panel = await open()
  await panel.get('form').trigger('submit')
  await flushPromises()
  await panel.find('[popover]').trigger('toggle', { newState: 'closed' })
  expect(signal?.aborted).toBe(true)
})
