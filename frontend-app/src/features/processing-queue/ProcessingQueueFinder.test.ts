import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { processingItemRow } from '../../api/processing-items.fixtures'
import ProcessingQueueRoute from './ProcessingQueueRoute.vue'
import { ProcessingQueue, type ProcessingQueueApi } from './queue'
import '../../../../frontend/js/research-links.js'

enableAutoUnmount(afterEach)
afterEach(() => {
  document.body.innerHTML = ''
})

async function openQueue() {
  const items = ['a', 'b', 'c'].map(id => processingItemRow({ id, original_filename: id + '.pdf' }))
  const list = vi.fn().mockResolvedValueOnce({ items, nextCursor: 'next' })
    .mockResolvedValueOnce({ items: [processingItemRow({ id: 'd', original_filename: 'north.pdf' })], nextCursor: null })
  const queue = new ProcessingQueue({ list } as unknown as ProcessingQueueApi)
  const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] }, attachTo: document.body })
  await flushPromises()
  const field = (id: string, key: string) => view.get(`[data-processing-item-id="${id}"] [data-field="${key}"]`)
  const hits = () => view.findAll('[data-finder-id]').map(row => row.attributes('data-finder-id'))
  return { queue, view, field, hits }
}

describe('Processing queue finder', () => {
  it('keeps Enter in the finder for zero or several matches and names the count', async () => {
    const { view } = await openQueue()
    await view.get('[data-processing-find]').trigger('click')
    const input = view.get<HTMLInputElement>('.queue-finder input')
    input.element.focus()
    await input.setValue('missing')
    await input.trigger('keydown', { key: 'Enter' })
    expect(document.activeElement).toBe(input.element)
    await input.setValue('c.pdf')
    expect(view.get('.queue-finder [role=status]').text()).toBe('1 match')
    await input.setValue('pdf')
    expect(view.get('.queue-finder [role=status]').text()).toBe('3 matches')
    await input.trigger('keydown', { key: 'Enter' })
    expect(document.activeElement).toBe(view.get('[data-finder-id="a"]').element)
  })

  it('searches live fields, jumps to a single match and preserves other edits and choices', async () => {
    const { view, field, hits, queue } = await openQueue()
    await field('a', 'title').setValue('Keep me')
    await field('c', 'title').setValue('Coastal survey')
    await field('c', 'author_text').setValue('Søren')
    await field('c', 'year').setValue('1983')
    queue.toggle('b', true)
    await view.get('[data-processing-find]').trigger('click')
    const input = view.get('.queue-finder input')
    for (const query of ['SURVEY', 'sØren', '1983', 'c.pdf', '1983 coastal', 'søren survey']) {
      await input.setValue(query)
      expect(hits()).toEqual(['c'])
    }
    await input.trigger('keydown', { key: 'Enter', isComposing: true })
    expect(hits()).toEqual(['c'])
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(document.activeElement?.textContent).toBe('c.pdf')
    expect(view.get('[data-processing-position]').text()).toBe('3 / 3')
    expect((field('a', 'title').element as HTMLInputElement).value).toBe('Keep me')
    expect([...queue.state.selected]).toEqual(['b'])
  })

  it('isolates import blockers without changing selection and goes directly to a lone blocker', async () => {
    const { view, field, hits, queue } = await openQueue()
    for (const id of ['a', 'b', 'c']) await field(id, 'title').setValue(id)
    queue.toggle('a', true)
    queue.toggle('c', true)
    await flushPromises()
    await view.get('[data-processing-batch-unsaved]').trigger('click')
    expect(hits()).toEqual(['a', 'c'])
    expect(view.get('[data-processing-import-selected]').isVisible()).toBe(false)
    await view.get('[data-finder-selected]').trigger('click')
    expect(hits()).toEqual(['a', 'b', 'c'])
    await view.get('[data-finder-close]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(view.get('[data-processing-batch-unsaved]').element)
    queue.toggle('a', false)
    await flushPromises()
    await view.get('[data-processing-batch-unsaved]').trigger('click')
    await flushPromises()
    expect(document.activeElement?.textContent).toBe('c.pdf')
    expect(view.get('[data-processing-import-selected]').attributes('disabled')).toBeDefined()
    expect([...queue.state.dirty].sort()).toEqual(['a', 'b', 'c'])
  })

  it('keeps the query across pagination and lets Escape clear it before returning to Find', async () => {
    const { view, hits } = await openQueue()
    const find = view.get('[data-processing-find]')
    await find.trigger('click')
    const input = view.get('.queue-finder input')
    await input.setValue('north')
    expect(hits()).toEqual([])
    await view.get('[data-finder-more]').trigger('click')
    await flushPromises()
    expect(hits()).toEqual(['d'])
    await input.trigger('keydown', { key: 'Escape' })
    expect(hits()).toEqual(['a', 'b', 'c', 'd'])
    await input.trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(document.activeElement).toBe(find.element)
    expect(view.get('[data-processing-position]').text()).toBe('1 / 4')
  })
})
