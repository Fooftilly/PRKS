import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import '../../../../frontend/js/passage-state.js'
import { t } from '../../i18n'
import type { Highlight, HighlightList } from '../highlights/model'

const request = vi.hoisted(() => vi.fn())
vi.mock('../../api/http', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/http')>()), prksApiRequest: request }))
import SearchHighlights from './SearchHighlights.vue'
import { browserSearchIntents } from './intents'

const row = (id: string, more: Partial<Highlight> = {}): Highlight => ({
  id, passage_id: '', passage: null, work_id: 'W-1', type: '9', page_index: 4, page_label: '', chapter: null, color: '#ffcd45', meaning: '', comment: '',
  text: `Sand ${id}`, text_state: 'read', revision: 0, ...more,
})
const answer = (...highlights: Highlight[]): HighlightList => ({
  total: highlights.length, highlights,
  works: [{ id: 'W-1', title: 'Dunes', author_text: 'Ana Marsh', year: '1995', published_date: null, linked_people: [] }],
})

let page: VueWrapper | null = null
let queue: unknown[]
const count = vi.fn()

async function open() {
  page = mount(SearchHighlights, { props: { search: 'sand', any: true, generation: 1, count: null, 'onUpdate:count': (now) => { count(now); void page?.setProps({ count: now }) }, open: () => undefined } })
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

it('names the chapter of a book, or its part', async () => {
  request.mockResolvedValue(answer(row('a', { chapter: 'The Harbour' }), row('b', { chapter: '' })))
  const wrapper = await open()
  expect(wrapper.findAll('.search-highlight__source').map((each) => each.text())).toEqual(['Dunes · The Harbour', 'Dunes · Part 5'])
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
  await wrapper.setProps({ search: 'mud' })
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

it('shows the Passage in its own row when a change on the way takes its highlight away', async () => {
  window.prksHighlightFields = (item) => item as ReturnType<NonNullable<typeof window.prksHighlightFields>>
  const passage = (more = {}) => ({ title: 'Kept', text: 'Sand moves', page_index: 6, page_label: 'vii', chapter: null, text_state: 'read' as const, ...more })
  queue = [
    ...['a', 'b', 'c'].map((id, at) => ({ operation: 'DELETE_PDF_ANNOTATION', entity_id: 'W-1', status: 'queued', sequence: at, payload: { annotation_id: id } })),
    { operation: 'SET_PASSAGE_FIELDS', entity_type: 'passage', entity_id: 'PS-1', status: 'pending', sequence: 4, payload: { fields: { title: 'New title' } } },
    { operation: 'DELETE_PASSAGE', entity_type: 'passage', entity_id: 'PS-2', status: 'pending', sequence: 5, payload: {} },
  ]
  request.mockResolvedValue(answer(row('a', { passage_id: 'PS-1', passage: passage() }), row('b', { passage_id: 'PS-2', passage: passage() }),
    row('c', { passage_id: 'PS-3', passage: passage({ text: 'Mud' }) }), row('d')))
  const wrapper = await open()
  const shown = wrapper.findAll('.search-highlight')
  expect(shown.map((each) => each.attributes('data-highlight-id'))).toEqual(['PS-1', 'd'])
  expect(shown[0]!.text()).toContain('Sand moves')
  expect(shown[0]!.text()).toContain('New title')
  expect(shown[0]!.text()).toContain('p. vii')
})

it('shows the Passages as this device changed them', async () => {
  const passage = (id: string, more: Partial<Highlight> = {}) => row(id, { type: 'passage', passage_id: id, comment: 'Old title', ...more })
  const op = (operation: string, id: string, title?: string) => ({ operation, entity_type: 'passage', entity_id: id, status: 'pending', sequence: 1, payload: { fields: { title } } })
  queue = [op('DELETE_PASSAGE', 'PS-1'), op('DELETE_PASSAGE', 'PS-9'), op('SET_PASSAGE_FIELDS', 'PS-2', 'New title'), op('SET_PASSAGE_FIELDS', 'PS-3', 'Mud')]
  request.mockResolvedValue(answer(passage('PS-1'), passage('PS-2'), passage('PS-3', { text: 'Silt', comment: 'Sand' }), row('a', { passage_id: 'PS-9' })))
  const wrapper = await open()
  const shown = wrapper.findAll('.search-highlight')
  expect(shown.map((each) => each.attributes('data-highlight-id'))).toEqual(['PS-2', 'a'])
  expect(shown[0]!.text()).toContain('New title')
  expect(shown[1]!.text()).not.toContain('Saved Passage')
})

it('says why there is no list', async () => {
  request.mockRejectedValue(new TypeError('offline'))
  const wrapper = await open()
  expect(wrapper.text()).toContain('not stored on this device')
  expect(count).not.toHaveBeenCalled()
})

it('returns to the tab of the same visit only', () => {
  const navigation = { routeStates: new Map([['1 #/search?q=sand', { tab: 'highlights' }]]) }
  const tabOf = (visit: string) => browserSearchIntents({ tabId: 't1', visit, navigation }, 1, '#/search?q=sand').tab
  expect([tabOf('1 #/search?q=sand'), tabOf('3 #/search?q=sand')]).toEqual(['highlights', null])
})

it('says that the list is not whole without a connection: the device has no saved Passages', async () => {
  window.prksOfflinePeekEntity = async () => answer(row('a'))
  request.mockRejectedValue(new TypeError('offline'))
  const wrapper = await open()
  expect(wrapper.findAll('.search-highlight')).toHaveLength(1)
  expect(wrapper.text()).toContain('stores only a part of these highlights')
})

it('reads the same search again after a repaint', async () => {
  request.mockResolvedValue(answer(row('a')))
  const wrapper = await open()
  await vi.waitFor(() => expect(wrapper.findAll('.search-highlight')).toHaveLength(1))
  request.mockResolvedValue(answer(row('a'), row('b')))
  await wrapper.setProps({ generation: 2 })
  await vi.waitFor(() => expect(wrapper.findAll('.search-highlight')).toHaveLength(2))
})

it('reads the words after !h, and lets the server read a search that also names files', async () => {
  request.mockResolvedValue(answer(row('a')))
  const wrapper = await open()
  await wrapper.setProps({ search: '!h sand' })
  await vi.waitFor(() => expect(request.mock.lastCall![1].query).toMatchObject({ q: 'sand' }))
  await wrapper.setProps({ search: '!h sand !a marsh' })
  await vi.waitFor(() => expect(request.mock.lastCall![1].query).toMatchObject({ search: '!h sand !a marsh', any: '1' }))
  expect(request.mock.lastCall![1].query.q).toBeUndefined()
  await wrapper.setProps({ any: false })
  await vi.waitFor(() => expect(request.mock.lastCall![1].query).toMatchObject({ search: '!h sand !a marsh' }))
  await vi.waitFor(() => expect(request.mock.lastCall![1].query.any).toBeUndefined())
  expect(request.mock.lastCall![1].query.q).toBeUndefined()
  await flushPromises()
  expect(wrapper.findAll('mark').map((mark) => mark.text())).toEqual(['Sand'])
  // What this device keeps does not say who wrote a file.
  request.mockRejectedValue(new TypeError('offline'))
  window.prksOfflinePeekEntity = async () => answer(row('a'))
  await wrapper.setProps({ search: '!h sand !a nobody' })
  await vi.waitFor(() => expect(wrapper.text()).toContain(t('highlights.panel.unavailable')))
  expect(wrapper.findAll('.search-highlight')).toHaveLength(0)
})
