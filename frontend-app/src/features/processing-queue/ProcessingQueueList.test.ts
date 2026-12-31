import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { processingItemRow } from '../../api/processing-items.fixtures'
import type { ProcessingItemPdf } from '../../api/processing-items'
import ProcessingQueueList from './ProcessingQueueList.vue'
import type { ProcessingQueueState } from './queue'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
})

const READ: ProcessingItemPdf = { state: 'read', page_count: 1, title: '', author_text: '', year: '', doi: '', isbn: '', publisher: '', first_line: '', has_text: true }

function setup(pdfs: (ProcessingItemPdf | null)[]) {
  const state = reactive({
    items: pdfs.map((pdf, n) => processingItemRow({ id: String(n), original_filename: `${n}.pdf`, pdf, draft: { ...processingItemRow().draft!, title: '' } })),
    selected: new Set<string>(), busy: new Map(), dirty: new Set<string>(), errors: {}, departures: [],
  }) as unknown as ProcessingQueueState
  const view = mount(ProcessingQueueList, {
    props: { state, current: '0', batchPending: false, titles: new Map() }, attachTo: document.body,
  })
  return { state, view }
}

describe('Processing queue list', () => {
  it('tells one file from another by its title, its first line, or why there is none', async () => {
    const { state, view } = setup([
      { ...READ, title: 'Harbour records', first_line: 'Page 1' },
      { ...READ, first_line: 'On tides' },
      { ...READ, has_text: false },
      { ...READ, state: 'protected', has_text: false },
      { ...READ, state: 'unreadable', has_text: false },
      null,
    ])
    const lines = () => view.findAll('[data-processing-row] small').map(line => line.text())
    expect(lines()).toEqual(['Harbour records', 'On tides', 'Scan, no text', 'Protected with a password', 'PRKS cannot read this PDF', ''])
    expect(view.findAll('[data-processing-row]').map(row => row.find('img').exists())).toEqual([true, true, true, false, false, true])
    await view.setProps({ titles: new Map([['1', { title: 'Typed' }]]) })
    state.dirty.add('0')
    await flushPromises()
    expect(lines().slice(0, 2)).toEqual(['Unsaved changes.', 'Typed'])
  })

  it('shows an empty sheet when a picture cannot be made, and the PDF when it is pressed', async () => {
    const { view } = setup([READ])
    await view.get('img').trigger('error')
    expect(view.find('img').exists()).toBe(false)
    await view.get('[data-processing-picture]').trigger('click')
    expect(view.emitted('look')).toEqual([['0']])
  })

  it('tells an import at its place for a while, and longer under the focus', async () => {
    const { state, view } = setup([READ, READ])
    state.departures = [
      { id: 'x', before: '1', count: 1, title: 'Tide', workId: 'W/1' },
      { id: 'y', before: null, count: 3, title: 'Last', workId: 'W2' },
    ]
    await flushPromises()
    const kinds = view.findAll('.processing-queue__row').map(row => row.attributes('data-processing-row') ?? row.text())
    expect(kinds).toEqual(['0', 'Imported “Tide”.Open', '1', 'Imported 3 files'])
    expect(view.get('a').attributes('href')).toBe('#/works/W%2F1')
    expect((view.vm as unknown as { focusImported: () => boolean }).focusImported()).toBe(true)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(view.emitted('forget')).toEqual([['y']])
    view.get<HTMLElement>('a').element.blur()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(view.emitted('forget')?.at(-1)).toEqual(['x'])
  })
})
