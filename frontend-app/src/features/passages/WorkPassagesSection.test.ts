import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WorkPassagesSection from './WorkPassagesSection.vue'
import type { PassageRow } from './model'

const WORK = 'W-1'

function row(extra: Partial<PassageRow> = {}): PassageRow {
  return {
    id: 'PS-1', work_id: WORK, asset_id: 'AS-1', source_state: 'current',
    page_index_start: 5, page_index_end: 5, page_label_start: 'iv', page_label_end: 'iv',
    quote: 'the quoted text', capture_method: 'pdf_text', title: '', revision: 2,
    ...extra,
  }
}

interface World {
  server: PassageRow[] | null
  operations: unknown[]
  reads: number
  wake: () => void
}

function world(server: PassageRow[] | null, operations: unknown[] = []): World {
  const state: World = { server, operations, reads: 0, wake: () => undefined }
  window.prksSync = {
    store: { listOperations: async () => state.operations },
    subscribe: (listener) => {
      state.wake = () => listener()
      return () => undefined
    },
  }
  window.prksReadWorkPassages = vi.fn(async () => {
    state.reads += 1
    if (state.server === null) throw new Error('offline')
    return { value: state.server }
  })
  // The overlay itself is the classic runtime's: here a waiting capture is one more row.
  window.prksEffectiveWorkPassages = (rows, waiting) => [
    ...(rows as PassageRow[]),
    ...waiting
      .filter((op) => (op as { status: string }).status === 'pending')
      .map((op) => row({ id: (op as { entity_id: string }).entity_id, pending: true, quote: 'waiting words' })),
  ]
  return state
}

const capture = (id: string, status = 'pending') =>
  ({ op_id: `op-${id}`, entity_id: id, entity_type: 'passage', status, local_context: { work_id: WORK } })

function open(hasPdf = true) {
  return mount(WorkPassagesSection, {
    props: { workId: WORK, ownerTabId: 'main', ownerGeneration: 3, hasPdf },
    attachTo: document.body,
  })
}

afterEach(() => {
  document.body.innerHTML = ''
  delete window.prksSync
  delete window.prksReadWorkPassages
  delete window.prksEffectiveWorkPassages
  delete window.prksSavePassageTitleDurably
  delete window.prksDeletePassageDurably
  delete window.prksShowWorkPdfPage
  delete window.prksConfirmDestructive
})

describe('Passages in the Work panel', () => {
  it('lists each Passage with its quote and its page', async () => {
    world([row({ title: 'On method' }), row({ id: 'PS-2', capture_method: 'transcription', source_state: 'replaced' })])
    const view = open()
    await flushPromises()
    const rows = view.findAll('[data-prks-role="work-passage"]')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('On method')
    expect(rows[0].find('blockquote').text()).toBe('the quoted text')
    expect(rows[0].text()).toContain('Page iv (PDF 6)')
    expect(rows[1].text()).toContain('Transcription')
    expect(rows[1].text()).toContain('The file was replaced after this capture')
    expect(rows[1].text()).not.toContain('Go to page')
  })

  it('says how to capture when a PDF Work has no Passage, and shows nothing for another Work', async () => {
    world([])
    const pdf = open()
    await flushPromises()
    expect(pdf.text()).toContain('Select text in the PDF and choose Save as Passage.')
    const other = open(false)
    await flushPromises()
    expect(other.find('[data-prks-work-passages]').exists()).toBe(false)
  })

  it('shows a capture that waits, also when the list cannot be read', async () => {
    world(null, [capture('PS-9')])
    const view = open()
    await flushPromises()
    expect(view.text()).toContain('PRKS could not read the saved Passages.')
    expect(view.text()).toContain('waiting words')
    expect(view.text()).toContain('Waiting to sync')
  })

  it('shows a new capture from the queue without another read of the list', async () => {
    const state = world([row()])
    const view = open()
    await flushPromises()
    state.operations = [capture('PS-9')]
    state.wake()
    await flushPromises()
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(2)
    expect(state.reads).toBe(1)
  })

  it('reads the list again when the server answered a waiting operation', async () => {
    const state = world([row()], [capture('PS-9')])
    const view = open()
    await flushPromises()
    state.operations = [capture('PS-9', 'acknowledged')]
    state.server = [row(), row({ id: 'PS-9', quote: 'recorded words' })]
    state.wake()
    await flushPromises()
    expect(state.reads).toBe(2)
    expect(view.text()).toContain('recorded words')
    expect(view.text()).not.toContain('Waiting to sync')
  })

  it('shows the page in the pane that owns the Work', async () => {
    world([row()])
    window.prksShowWorkPdfPage = vi.fn(() => true)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Go to the page of the Passage “the quoted text”"]').trigger('click')
    expect(window.prksShowWorkPdfPage).toHaveBeenCalledWith('main', 3, WORK, 5)
  })

  it('saves a title on the revision the row showed and closes the editor', async () => {
    world([row({ title: 'Old' })])
    window.prksSavePassageTitleDurably = vi.fn(async () => null)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    const field = view.get('input')
    expect(document.activeElement).toBe(field.element)
    expect((field.element as HTMLInputElement).value).toBe('Old')
    await field.setValue('New')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(window.prksSavePassageTitleDurably).toHaveBeenCalledWith('PS-1', 'New', { value: 'Old', revision: 2 }, WORK)
    expect(view.find('input').exists()).toBe(false)
  })

  it('keeps the editor open with the reason when the title is refused', async () => {
    world([row()])
    window.prksSavePassageTitleDurably = vi.fn(async () => {
      throw new Error('The title cannot be saved as it is.')
    })
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of the Passage “the quoted text”"]').trigger('click')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(view.get('[role="status"]').text()).toBe('The title cannot be saved as it is.')
    expect(view.find('input').exists()).toBe(true)
  })

  it('deletes only after the confirmation that names the action', async () => {
    world([row()])
    window.prksDeletePassageDurably = vi.fn(async () => null)
    window.prksConfirmDestructive = vi.fn(async () => false)
    const view = open()
    await flushPromises()
    const remove = view.get('button[aria-label="Delete the Passage “the quoted text”"]')
    await remove.trigger('click')
    await flushPromises()
    expect(window.prksConfirmDestructive).toHaveBeenCalledWith({
      title: 'Delete this Passage?',
      message: 'PRKS deletes the Passage “the quoted text”. The PDF and its annotations do not change.',
      confirmLabel: 'Delete Passage',
    })
    expect(window.prksDeletePassageDurably).not.toHaveBeenCalled()
    window.prksConfirmDestructive = vi.fn(async () => true)
    await remove.trigger('click')
    await flushPromises()
    expect(window.prksDeletePassageDurably).toHaveBeenCalledWith('PS-1', { work_id: WORK, label: 'the quoted text' })
  })
})
