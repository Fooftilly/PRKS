import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { PrksApiError } from '../../api/http'

const request = vi.hoisted(() => vi.fn())
vi.mock('../../api/http', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/http')>()), prksApiRequest: request }))
import SearchNotes from './SearchNotes.vue'

const note = (id: string, more: object = {}) => ({ kind: 'note', id, title: `Title ${id}`, excerpt: 'Start', text: 'The sand moves', in_text: true, ...more })
let page: VueWrapper | null = null
const count = vi.fn()

async function open(search = '!n sand', any = false) {
  page = mount(SearchNotes, { props: { search, any, generation: 1, count: null, 'onUpdate:count': count } })
  await flushPromises()
  return page
}
beforeEach(() => {
  count.mockReset()
  request.mockReset()
})
afterEach(() => { page?.unmount(); page = null })

it('shows both kinds with the words marked, and the link opens the note there', async () => {
  request.mockResolvedValue({ total: 2, notes: [note('N-1'), note('W-1', { kind: 'work', title: 'Sand dunes', text: '', in_text: false })] })
  const wrapper = await open()
  expect(request.mock.calls[0]).toMatchObject(['/api/search/notes', { query: { q: '!n sand' } }])
  expect(wrapper.findAll('a').map((link) => link.attributes('href'))).toEqual(['#/notes/N-1', '#/works/W-1'])
  expect(wrapper.findAll('mark').map((mark) => mark.text())).toEqual(['sand', 'Sand'])
  expect(wrapper.findAll('.search-note__kind').map((kind) => kind.text())).toEqual(['Note', 'File notes'])
  const places = wrapper.findAll('li').map((row) => row.attributes('data-prks-found'))
  expect(JSON.parse(places[0]!)).toMatchObject({ ownerId: 'N-1', field: 'notes', texts: expect.arrayContaining(['sand']) })
  expect(places[1]).toBeUndefined()
  expect(count).toHaveBeenLastCalledWith(2)
})

it('names a note by the start of its text, and opens Find also without a line to show', async () => {
  window.prksNoteName = (each) => each.title || (each.text ?? each.excerpt ?? '')
  request.mockResolvedValue({ total: 1, notes: [note('N-1', { title: '', excerpt: 'Meeting notes', text: '' })] })
  const wrapper = await open('!n "sand moves"', true)
  expect(request.mock.calls[0]![1]).toMatchObject({ query: { any: '1' } })
  expect(wrapper.get('.search-note__title').text()).toBe('Meeting notes')
  expect(wrapper.get('li').attributes('data-prks-found')).toBeDefined()
  await wrapper.setProps({ any: false })
  await flushPromises()
  expect(request.mock.calls[1]![1].query).toEqual({ q: '!n "sand moves"' })
  delete window.prksNoteName
})

it.each([{ total: 1, notes: [null] }, { total: '1', notes: [] }, { total: 0, notes: [note('N-1')] }, { total: 1, notes: [note('N-1', { kind: 'x' })] }, null])('refuses a bad answer: %j', async (answer) => {
  request.mockResolvedValue(answer)
  const wrapper = await open()
  expect(wrapper.text()).toContain('could not be searched')
  expect(count.mock.calls.flat().filter((each) => each !== null)).toEqual([])
})

it('reads the same search again after a repaint, and keeps the rows until then', async () => {
  request.mockResolvedValue({ total: 1, notes: [note('N-1')] })
  const wrapper = await open()
  request.mockResolvedValue({ total: 2, notes: [note('N-2'), note('N-1')] })
  await wrapper.setProps({ generation: 2 })
  expect(wrapper.findAll('li')).toHaveLength(1)
  await flushPromises()
  expect(wrapper.findAll('li')).toHaveLength(2)
  expect(count).toHaveBeenLastCalledWith(2)
  await wrapper.setProps({ generation: 3, search: '!n mud' })
  await flushPromises()
  expect(request).toHaveBeenCalledTimes(3)
})

it('draws the rows in steps and says when the server has more', async () => {
  request.mockResolvedValue({ total: 90, notes: Array.from({ length: 60 }, (_, at) => note(`N-${at}`)) })
  const wrapper = await open()
  expect(wrapper.findAll('li')).toHaveLength(50)
  await wrapper.get('[data-search-notes-more]').trigger('click')
  expect(wrapper.findAll('li')).toHaveLength(60)
  expect(wrapper.text()).toContain('the first 60 of 90 notes')
})

it('tells no connection and a refusal apart, and has no count then', async () => {
  request.mockRejectedValue(new TypeError('offline'))
  const wrapper = await open()
  expect(wrapper.text()).toContain('needs a connection')
  request.mockRejectedValue(new PrksApiError('No', 500, ''))
  await wrapper.setProps({ search: 'mud' })
  await flushPromises()
  expect(wrapper.text()).toContain('could not be searched')
  request.mockResolvedValue({ total: 0, notes: [] })
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('No note has these words')
  expect(count.mock.calls.flat()).toEqual([null, null, null, 0].slice(-count.mock.calls.length))
})
