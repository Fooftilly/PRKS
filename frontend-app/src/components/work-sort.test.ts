import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkSort } from './work-sort'

const works = [
  { id: 'W1', title: 'Chapter 10', year: '1999', created_at: '2026-01-03', last_opened_at: '',
    linked_people: [{ role_type: 'Editor', first_name: 'Ann', last_name: 'Aalto' }, { role_type: 'Author', first_name: 'Iris', last_name: 'Young' }] },
  { id: 'W2', title: 'Chapter 2', year: '', created_at: '2026-01-01', last_opened_at: '2026-02-01', author_text: 'Čapek, K.' },
  { id: 'W3', title: 'chapter 1', year: '2004', created_at: '2026-01-02', last_opened_at: '2026-02-02', primary_author: 'Dole' },
]

async function modules() {
  vi.resetModules()
  return { ...await import('./work-sort'), PrksWorkSort: (await import('./PrksWorkSort.vue')).default }
}

describe('the order of a file list', () => {
  beforeEach(() => localStorage.clear())

  it.each<[WorkSort, string[]]>([
    [{ field: 'match', descending: false }, ['W1', 'W2', 'W3']],
    [{ field: 'title', descending: false }, ['W3', 'W2', 'W1']],
    [{ field: 'title', descending: true }, ['W1', 'W2', 'W3']],
    [{ field: 'author', descending: false }, ['W2', 'W3', 'W1']],
    [{ field: 'year', descending: true }, ['W3', 'W1', 'W2']],
    [{ field: 'year', descending: false }, ['W1', 'W3', 'W2']],
    [{ field: 'added', descending: true }, ['W1', 'W3', 'W2']],
    [{ field: 'opened', descending: true }, ['W3', 'W2', 'W1']],
    [{ field: 'opened', descending: false }, ['W2', 'W3', 'W1']],
  ])('%o', async (sort, ids) => {
    const { sortWorks } = await modules()
    expect(sortWorks(works, sort).map((work) => work.id)).toEqual(ids)
  })

  it('orders an interview without an author by the person interviewed', async () => {
    const { sortWorks } = await modules()
    const talk = { id: 'W4', title: 'Talk', linked_people: [
      { role_type: 'Interviewer', first_name: 'Ivo', last_name: 'Zec' }, { role_type: 'Interviewee', first_name: 'Eva', last_name: 'Dvorak' }] }
    expect(sortWorks([...works, talk], { field: 'author', descending: false }).map((work) => work.id)).toEqual(['W2', 'W3', 'W4', 'W1'])
  })

  it('puts files of the same moment in the order of the server: by id alone', async () => {
    const { sortWorks } = await modules()
    const same = [{ id: 'W2', title: 'A', created_at: '2026-01-01' }, { id: 'W1', title: 'B', created_at: '2026-01-01' }]
    expect(sortWorks(same, { field: 'added', descending: true }).map((work) => work.id)).toEqual(['W1', 'W2'])
    expect(sortWorks(same, { field: 'year', descending: true }).map((work) => work.id)).toEqual(['W2', 'W1'])
  })

  it('keeps one choice for each kind of list', async () => {
    const first = await modules()
    expect(first.workSort('folder')).toEqual({ field: 'title', descending: false })
    expect(first.workSort('recent')).toEqual({ field: 'opened', descending: true })
    const menu = mount(first.PrksWorkSort, { props: { list: 'folder', count: 2 } })
    await menu.get('select').setValue('year')
    expect(menu.get('button').attributes('aria-label')).toBe('Order: newest first')
    await menu.get('button').trigger('click')
    expect(menu.get('button').attributes('aria-label')).toBe('Order: oldest first')

    const next = await modules()
    expect(next.workSort('folder')).toEqual({ field: 'year', descending: false })
    expect(next.workSort('type')).toEqual({ field: 'title', descending: false })
  })

  it('offers the best match, without a direction, only where the server ranks', async () => {
    const { PrksWorkSort, workSort } = await modules()
    const search = mount(PrksWorkSort, { props: { list: 'search', count: 2 } })
    expect(search.get('select').element.value).toBe('match')
    expect(search.find('button').exists()).toBe(false)
    expect(mount(PrksWorkSort, { props: { list: 'folder', count: 2 } }).find('option[value="match"]').exists()).toBe(false)
    localStorage.setItem('prks.ui.workSort', JSON.stringify({ folder: { field: 'match', descending: false } }))
    expect((await modules()).workSort('folder').field).toBe('title')
    expect(workSort('search').field).toBe('match')
  })
})
