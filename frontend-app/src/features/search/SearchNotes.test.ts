import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { PrksApiError } from '../../api/http'

const request = vi.hoisted(() => vi.fn())
vi.mock('../../api/http', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/http')>()), prksApiRequest: request }))
import SearchNotes from './SearchNotes.vue'

const note = (id: string, more: object = {}) => ({ kind: 'note', id, title: `Title ${id}`, excerpt: 'Start', text: 'The sand moves', ...more })
let page: VueWrapper | null = null
const count = vi.fn()

async function open(search = '!n sand') {
  page = mount(SearchNotes, { props: { search, count: null, 'onUpdate:count': count } })
  await flushPromises()
  return page
}
beforeEach(() => {
  count.mockReset()
  request.mockReset()
})
afterEach(() => { page?.unmount(); page = null })

it('shows both kinds with the words marked, and the link opens the note there', async () => {
  request.mockResolvedValue({ total: 2, notes: [note('N-1'), note('W-1', { kind: 'work', title: 'Sand dunes', text: '' })] })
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
