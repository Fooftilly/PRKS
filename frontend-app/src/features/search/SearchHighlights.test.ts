import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import type { Highlight, HighlightList } from '../highlights/model'

const request = vi.hoisted(() => vi.fn())
vi.mock('../../api/http', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/http')>()), prksApiRequest: request }))
import SearchHighlights from './SearchHighlights.vue'
import { keepSearchTab, keptSearchTab } from './search-tabs'

const row = (id: string, more: Partial<Highlight> = {}): Highlight => ({
  id, passage_id: '', work_id: 'W-1', type: '9', page_index: 4, page_label: '', color: '#ffcd45', meaning: '', comment: '',
  text: `Sand ${id}`, text_state: 'read', ...more,
})
const answer = (...highlights: Highlight[]): HighlightList => ({
  total: highlights.length, highlights,
  works: [{ id: 'W-1', title: 'Dunes', author_text: 'Ana Marsh', year: '1995', published_date: null, linked_people: [] }],
})

let page: VueWrapper | null = null
let queue: unknown[]
const count = vi.fn()

async function open() {
  page = mount(SearchHighlights, { props: { words: 'sand', count: null, 'onUpdate:count': (now) => { count(now); void page?.setProps({ count: now }) }, open: () => undefined } })
  await flushPromises()
  return page
}
beforeEach(() => {
  queue = []
  count.mockReset()
  request.mockReset()
  window.prksOfflinePeekEntity = async () => null
  window.prksRefreshPendingPdfAnnotations = async () => queue
  window.prksSync = { subscribe: () => () => undefined }
})
afterEach(() => { page?.unmount(); page = null })

it('asks for highlights and Passages, and names the place of each', async () => {
  request.mockResolvedValue(answer(row('a', { comment: 'Grey sand' }), row('PS-1', { type: 'passage', passage_id: 'PS-1', page_label: 'iv' })))
  const wrapper = await open()
  expect(request.mock.calls[0]![1].query).toMatchObject({ q: 'sand', passages: '1' })
  expect(wrapper.findAll('mark').map((mark) => mark.text())).toEqual(['Sand', 'sand', 'Sand'])
  expect(wrapper.findAll('.search-highlight__source').map((each) => each.text())).toEqual(['Dunes · p. 5', 'Dunes · p. iv'])
  expect(wrapper.findAll('a')[1]!.text()).toContain('Saved Passage.')
  expect(count).toHaveBeenLastCalledWith(2)
})

it('keeps the count of all meanings while one is chosen', async () => {
  request.mockResolvedValue(answer(row('a'), row('b')))
  const wrapper = await open()
  request.mockResolvedValue(answer(row('a')))
  await wrapper.get('select').setValue(wrapper.findAll('option')[1]!.element.value)
  await flushPromises()
  expect(wrapper.findAll('.search-highlight')).toHaveLength(1)
  expect(count).toHaveBeenLastCalledWith(2)
  request.mockResolvedValue(answer())
  await wrapper.setProps({ words: 'mud' })
  await vi.waitFor(() => expect(wrapper.text()).toContain('No highlight has these words'))
  expect(wrapper.find('select').exists()).toBe(false)
  expect(count).toHaveBeenLastCalledWith(0)
})

it('drops a highlight whose new comment on the way lost the words, and keeps the Passage', async () => {
  window.prksHighlightFields = (item) => item as ReturnType<NonNullable<typeof window.prksHighlightFields>>
  const change = (id: string) => ({ operation: 'SET_PDF_ANNOTATION', entity_id: 'W-1', status: 'queued', sequence: 1,
    payload: { annotation_id: id, annotation: { id, comment: 'Mud', color: '', meaning: '', place: '' } } })
  queue = [change('kept')]
  window.prksOfflinePeekEntity = async (kind) => kind === 'work-annotations-snapshot'
    ? { items: ['kept'].map((id) => ({ id, place: '' })) } : null
  request.mockResolvedValue(answer(row('kept', { text: 'Silt', comment: 'Sand', passage_id: 'PS-2' }), row('PS-3', { type: 'passage', passage_id: 'PS-3', text: 'Sand' })))
  const wrapper = await open()
  expect(wrapper.findAll('.search-highlight').map((each) => each.attributes('data-highlight-id'))).toEqual(['PS-3'])
})

it('says why there is no list', async () => {
  request.mockRejectedValue(new TypeError('offline'))
  const wrapper = await open()
  expect(wrapper.text()).toContain('not stored on this device')
  expect(count).not.toHaveBeenCalled()
})

it('returns to the highlights of the same search in the same tab', () => {
  keepSearchTab('t1', '#/search?q=sand', 'highlights')
  expect(keptSearchTab('t1', '#/search?q=sand')).toBe('highlights')
  expect([keptSearchTab('t2', '#/search?q=sand'), keptSearchTab('t1', '#/search?q=mud')]).toEqual(['files', 'files'])
  keepSearchTab('t1', '#/search?q=sand', 'files')
  expect(keptSearchTab('t1', '#/search?q=sand')).toBe('files')
})
