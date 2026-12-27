import '../../../frontend/js/research-links.js'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import RecentRoute from '../features/recent/RecentRoute.vue'
import SearchResultsCollection from '../features/search/SearchResultsCollection.vue'
import TypeDetailRoute from '../features/types/TypeDetailRoute.vue'

enableAutoUnmount(afterEach)

const rows = [
  { id: 'a', title: 'Marsh ecology', year: '2021' },
  { id: 'b', title: 'Marsh habitats', year: '2024' },
  { id: 'c', title: 'Alpine survey', year: '2024' },
]
const projection = {
      folders: [], rows, generation: 1, offlineCached: true, failure: null, emptyMessage: () => 'Empty' }
const selector = '.prks-collection-filter input'
const card = '.project-card--work-card'

describe('local file filters', () => {
  it('matches terms across fields in Recent, keeping the original cards and their selection', async () => {
    const view = mount(RecentRoute, { attachTo: document.body, props: { projection } })
    const input = view.get(selector)
    const first = view.get(card)
    // The bulk selection controller decorates the mounted cards outside Vue.
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.checked = true
    first.element.append(checkbox)
    await input.setValue('  2024  MARSH ')
    expect(view.findAll(card).filter(item => item.isVisible()).map(item => item.text())).toEqual([
      expect.stringContaining('Marsh habitats'),
    ])
    const status = view.get('.prks-collection-filter .prks-scope-line[role="status"]').element
    expect(status.textContent).toBe('1 of 3 matching')
    await input.setValue('unknown')
    expect(view.text()).toContain('No files match your search.')
    expect(status.textContent).toBe('0 of 3 matching')
    await input.setValue('marsh')
    expect(view.get('.prks-collection-filter [role="status"]').element).toBe(status)
    expect(status.textContent).toBe('2 of 3 matching')
    await input.trigger('keydown', { key: 'Escape' })
    expect(status.textContent).toBe('')
    expect(view.get(card).element).toBe(first.element)
    expect(first.isVisible()).toBe(true)
    expect(first.get('input:checked').element).toBe(checkbox)
    expect(document.activeElement).toBe(input.element)
  })

  it('keeps a type filter while the mounted route repaints and clears it on changing file type', async () => {
    const type = { ...projection, docType: 'article', label: 'Article' }
    const view = mount(TypeDetailRoute, { props: { projection: type } })
    const input = view.get<HTMLInputElement>(selector)
    await input.setValue('alpine')
    await view.setProps({ projection: { ...type, generation: 2, rows: rows.slice(0, 1) } })
    expect(input.element.value).toBe('alpine')
    expect(view.text()).toContain('No files match your search.')
    await view.get('.prks-collection-filter button').trigger('click')
    expect(view.find(selector).exists()).toBe(false)
    await view.setProps({ projection: type })
    await view.get(selector).setValue('alpine')
    await view.setProps({ projection: { ...type, docType: 'book', label: 'Book' } })
    expect(view.get<HTMLInputElement>(selector).element.value).toBe('')
  })

  it('scopes saved-view filters to each pane and leaves ordinary search alone', async () => {
    const view = mount(SearchResultsCollection, { props: { projection, sortList: 'search' } })
    expect(view.find(selector).exists()).toBe(false)
    const props = { projection, sortList: 'savedView' as const, filterScope: 'v1' }
    const left = mount(SearchResultsCollection, { attachTo: document.body, props })
    const right = mount(SearchResultsCollection, { attachTo: document.body, props })
    expect(left.get(selector).attributes('id')).not.toBe(right.get(selector).attributes('id'))
    await left.get(selector).setValue('ecology')
    expect(left.findAll(card).filter(item => item.isVisible())).toHaveLength(1)
    expect(right.findAll(card).filter(item => item.isVisible())).toHaveLength(3)
    await left.setProps({ filterScope: 'v2' })
    expect(left.get<HTMLInputElement>(selector).element.value).toBe('')
  })
})
