import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { processingItemRow } from '../../api/processing-items.fixtures'
import { ProcessingQueue, type ProcessingQueueApi, type ProcessingUploadNote } from './queue'
import ProcessingQueueRoute from './ProcessingQueueRoute.vue'
import { findAlikeWorks, type AlikeWork } from '../../api/works-alike'
import { alikeOfAdded } from '../alike/added'
import { largeUploads } from '../add-source/large-uploads'

vi.mock('../../api/works-alike', () => ({ findAlikeWorks: vi.fn(async () => []) }))

enableAutoUnmount(afterEach)
afterEach(() => {
  document.body.innerHTML = ''
})

function note(id: string): ProcessingUploadNote {
  return { batch: 0, key: 'key ' + id, filename: id + '.pdf', itemId: id, state: 'done', percent: 100, message: () => 'Queued', duplicates: null }
}

async function activity() {
  const items = ['a', 'b', 'c'].map(id => processingItemRow({ id, original_filename: id + '.pdf' }))
  const queue = new ProcessingQueue({ list: vi.fn(async () => ({ items, nextCursor: null })) } as unknown as ProcessingQueueApi)
  const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] }, attachTo: document.body })
  await flushPromises()
  queue.state.uploads = items.map(item => note(item.id))
  await flushPromises()
  return { view, state: queue.state }
}

describe('Processing activity', () => {
  it('keeps progress and failures ahead of collapsed receipts and opens a failed draft in place', async () => {
    const { view, state } = await activity()
    const status = view.get('[data-processing-activity-status]').element
    expect(status.getAttribute('role')).toBe('status')
    expect(view.findAll('.processing-activity [aria-live]')).toHaveLength(0)
    state.uploads.push({ ...note('d'), state: 'sending', itemId: null, percent: 32 })
    state.uploads.push({ ...note('e'), state: 'failed', itemId: null, message: () => 'Invalid PDF' })
    state.errors.b = () => 'Could not import'
    state.selected.add('c')
    await flushPromises()
    expect(view.get('[data-processing-upload-progress]').attributes('value')).toBe('32')
    expect(view.get('[data-processing-upload-state="failed"]').text()).toContain('Invalid PDF')
    expect(view.get('[data-processing-activity-status]').element).toBe(status)
    expect(status.textContent).toBe('Uploading…, Uploaded (3), Needs attention (2)')
    expect(view.get('[data-activity-file="a"]').isVisible()).toBe(false)
    await view.get('[data-activity-error="b"]').trigger('click')
    await flushPromises()
    expect(document.activeElement?.textContent).toBe('b.pdf')
    expect([...state.selected]).toEqual(['c'])
  })

  it('leaves the progress of a large file to its own row, and keeps another file of the same name', async () => {
    const { view, state } = await activity()
    const large = { ...note('d'), state: 'sending' as const, itemId: null, percent: 10 }
    state.uploads.push(large, { ...large, key: 'small', percent: 32 })
    largeUploads.push({ file: new File(['x'], large.filename), key: large.key, sent: 0, waiting: false, finishing: false, after: null, from: null, stop: () => {} })
    try {
      await flushPromises()
      expect(view.findAll('[data-processing-upload-progress]').map((one) => one.attributes('value'))).toEqual(['32'])
    } finally {
      largeUploads.length = 0
    }
  })

  it('checks only the open file, and offers the merge once it is imported', async () => {
    const known: AlikeWork = { id: 'W-1', title: 'Tide', author: '', year: '1998', folder: null, match: 'same' }
    const asked = vi.mocked(findAlikeWorks).mockResolvedValue([known])
    const merge = vi.fn()
    vi.stubGlobal('prksOpenWorkMerge', merge)
    const items = ['a', 'b'].map(id => processingItemRow({ id }))
    const queue = new ProcessingQueue({
      list: vi.fn(async () => ({ items, nextCursor: null })),
      importOne: vi.fn(async () => ({ itemId: 'a', workId: 'W-9', title: 'Tides', created: true })),
    } as unknown as ProcessingQueueApi)
    const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] }, attachTo: document.body })
    try {
      await vi.waitFor(() => expect(view.find('[data-processing-item-id="a"] [data-alike-match="same"]').exists()).toBe(true), { timeout: 2000 })
      expect(asked.mock.calls.map(([probe]) => probe.processing_item_id)).toEqual(['a'])
      await queue.importOne('a')
      await flushPromises()
      expect(alikeOfAdded('W-9')).toEqual([known])
      await view.get('[data-processing-alike="W-9"] [data-processing-merge-into="W-1"]').trigger('click')
      expect(merge).toHaveBeenCalledWith({ id: 'W-9' }, expect.objectContaining({ target: known }))
      await view.get('[data-processing-alike="W-9"] [data-alike-dismiss]').trigger('click')
      expect(view.find('[data-processing-alike]').exists()).toBe(false)
      expect(alikeOfAdded('W-9')).toEqual([])
      expect(document.activeElement).toBe(view.get('.processing-activity').element)
    } finally {
      vi.unstubAllGlobals()
      asked.mockResolvedValue([])
    }
  })

  it('switches between batches, retires imported receipts and resets an expanded upload list on replacement', async () => {
    const { view, state } = await activity()
    state.imported = ['a', 'd', 'e', 'f'].map(itemId => ({ itemId, title: 'Work ' + itemId, workId: 'W/' + itemId }))
    state.items.shift()
    await flushPromises()
    expect(view.find('[data-activity-file="a"]').exists()).toBe(false)
    const shown = () => view.findAll('[data-processing-imported] li').filter((row) => row.isVisible()).map((row) => row.text())
    expect(shown()).toEqual([])
    expect(view.get('[data-processing-activity-status]').text()).toContain('Imported (4), the latest is “Work f”')
    const queued = view.get('[data-activity-queued]')
    await queued.trigger('click')
    await view.get('[data-activity-file="c"]').trigger('click')
    await flushPromises()
    expect(document.activeElement?.textContent).toBe('c.pdf')
    expect(queued.attributes('aria-expanded')).toBe('false')
    await queued.trigger('click')
    await view.get('[data-activity-imported]').trigger('click')
    expect(shown()).toHaveLength(4)
    expect(view.get('[data-processing-imported] a').attributes('href')).toBe('#/works/W%2Ff')
    expect(queued.attributes('aria-expanded')).toBe('false')
    await queued.trigger('click')
    state.uploadBatch++
    state.uploads.push({ ...note('c'), batch: 1 }, { ...note('b'), batch: 1 })
    await flushPromises()
    expect(queued.attributes('aria-expanded')).toBe('false')
    expect(view.findAll('[data-activity-file]')).toHaveLength(2)
    state.items.pop()
    await flushPromises()
    expect(view.get('[data-activity-file="b"]').isVisible()).toBe(true)
  })

  it('links only loaded duplicate items while keeping the original filename readable', async () => {
    const { view, state } = await activity()
    state.uploads = [{ ...note('c'), duplicates: {
      works: [], more_items: false, more_works: false,
      items: [{ id: 'b', original_filename: 'b.pdf' }, { id: 'missing', original_filename: 'Other copy.pdf' }],
    } }]
    await flushPromises()
    const warning = view.get('.activity-duplicate')
    expect(warning.text()).toContain('Other copy.pdf')
    const buttons = warning.findAll('button')
    expect(buttons).toHaveLength(2)
    await buttons[1]!.trigger('click')
    await flushPromises()
    expect(document.activeElement?.textContent).toBe('b.pdf')
    await buttons[0]!.trigger('click')
    await flushPromises()
    expect(document.activeElement?.textContent).toBe('c.pdf')
    expect(state.selected.size).toBe(0)

    // The other copy still waits after this one is imported.
    state.items = state.items.filter(item => item.id !== 'c')
    state.imported = [{ itemId: 'c', title: 'C', workId: 'W-c' }]
    await flushPromises()
    expect(view.get('.activity-duplicate').text()).toContain('b.pdf')
    expect(view.get('.activity-duplicate').text()).not.toContain('Other copy.pdf')
    state.items = state.items.filter(item => item.id !== 'b')
    await flushPromises()
    expect(view.find('.activity-duplicate').exists()).toBe(false)
  })
})
