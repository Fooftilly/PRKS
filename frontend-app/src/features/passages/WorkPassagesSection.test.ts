import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../projects/records', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/records')>()),
  countLinkingProjects: vi.fn(async () => 0),
  passageLinks: vi.fn(async () => []),
  moveLinksToCorrection: vi.fn(async () => undefined),
}))
import WorkPassagesSection from './WorkPassagesSection.vue'
import { countLinkingProjects, moveLinksToCorrection, passageLinks } from '../projects/records'
import type { ProjectReference } from '../../api/projects'
import { pageLeaveGuard, resetPageLeaveGuardForTests } from '../../lifecycle/page-leave-guard'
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
  wake: (event?: unknown) => void
  /** A file of that Work changed: its labels, its bytes or an annotation. */
  sourceChanged: (workId: string) => void
  /** What the owning pane shows now. */
  owner: { generation: number; workId: string }
}

function world(server: PassageRow[] | null, operations: unknown[] = []): World {
  const state: World = { server, operations, reads: 0, wake: () => undefined, sourceChanged: () => undefined, owner: { generation: 3, workId: WORK } }
  window.prksCapturedWorkPanelStill = (pending) =>
    pending?.tabId === 'main' && pending.generation === state.owner.generation && pending.workId === state.owner.workId
  window.prksSync = {
    store: { listOperations: async () => state.operations },
    subscribe: (listener) => {
      state.wake = (event) => listener(event)
      return () => undefined
    },
  }
  window.prksWatchPassageSources = (listener) => {
    state.sourceChanged = listener
    return () => undefined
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

function open(fileAssetId = 'AS-1') {
  return mount(WorkPassagesSection, {
    props: { workId: WORK, ownerTabId: 'main', ownerGeneration: 3, fileAssetId, workTitle: 'Book' },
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
  delete window.prksBeginPdfPassageRegion
  delete window.prksCancelPdfPassageRegion
  delete window.prksCopyTextToClipboard
  delete window.prksSetPdfPassageCorrection
  delete window.prksPdfPassageCorrection
  delete window.prksConfirmDestructive
  delete window.prksCapturedWorkPanelStill
  delete window.prksWatchPassageSources
  delete window.prksOfflineRuntimeState
  delete window.prksOfflineRuntimeSubscribe
  delete window.prksGetTabContext
  delete window.prksConfirmUnsavedRouteLeave
  resetPageLeaveGuardForTests()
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
    expect(rows[0].get('.prks-work-passages__page').text()).toBe('Page iv (PDF 6)')
    expect(rows[1].find('.prks-work-passages__page').exists()).toBe(false)
  })

  it('says how to capture when a PDF Work has no Passage, and shows nothing for another Work', async () => {
    world([])
    const pdf = open()
    await flushPromises()
    expect(pdf.text()).toContain('Select text in the PDF and choose Save as Passage.')
    const other = open('')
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

  it('keeps the shown rows and says so when the queue cannot be read, until it can', async () => {
    const state = world([row()], [capture('PS-9')])
    const view = open()
    await flushPromises()
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(2)
    const store = window.prksSync!.store as { listOperations: () => Promise<unknown[]> }
    const working = store.listOperations
    store.listOperations = async () => { throw new Error('IndexedDB closed') }
    state.wake()
    await flushPromises()
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(2)
    expect(view.text()).toContain('waiting words')
    expect(view.text()).toContain('PRKS could not read the changes that wait to sync.')
    store.listOperations = working
    state.wake()
    await flushPromises()
    expect(view.text()).not.toContain('PRKS could not read the changes that wait to sync.')
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(2)
  })

  it('reads the list again when the connection returns', async () => {
    const state = world([row()])
    let connection: (state: string) => void = () => undefined
    window.prksOfflineRuntimeState = () => 'online'
    window.prksOfflineRuntimeSubscribe = (listener) => {
      connection = listener
      return () => undefined
    }
    const view = open()
    await flushPromises()
    expect(state.reads).toBe(1)
    connection('offline')
    state.server = [row(), row({ id: 'PS-2', quote: 'saved on another device' })]
    state.wake()
    await flushPromises()
    expect(state.reads).toBe(1)
    connection('online')
    await flushPromises()
    expect(state.reads).toBe(2)
    expect(view.text()).toContain('saved on another device')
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

  it('keeps the shown rows and an open title editor when a new read of the list fails', async () => {
    const state = world([row({ title: 'Old' }), row({ id: 'PS-2' })], [capture('PS-9')])
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await view.get('.prks-work-passages__edit input').setValue('Mine')
    state.server = null
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect(state.reads).toBe(2)
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(3)
    expect(view.text()).toContain('waiting words')
    expect(view.text()).toContain('PRKS could not read the saved Passages.')
    expect((view.get('.prks-work-passages__edit input').element as HTMLInputElement).value).toBe('Mine')
    state.server = [row({ title: 'Old' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(2)
    expect(view.text()).not.toContain('PRKS could not read the saved Passages.')
  })

  it('keeps a changed title whose Passage another place deleted until it is discarded', async () => {
    const state = world([row({ title: 'Old' }), row({ id: 'PS-2' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    const writeText = vi.fn(async () => undefined)
    window.prksCopyTextToClipboard = writeText
    const first = open()
    await flushPromises()
    await first.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await first.get('input').setValue('Mine')
    state.server = [row({ id: 'PS-2' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect(first.find('input').exists()).toBe(false)
    const stranded = first.get('[data-prks-role="stranded-title"]')
    expect(stranded.text()).toContain('This Passage was deleted in another place.')
    expect(stranded.text()).toContain('Mine')
    expect(pageLeaveGuard().held()).toEqual(['passage-title:main'])
    first.unmount()
    const again = open()
    await flushPromises()
    await again.get('[data-prks-role="stranded-title-copy"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('Mine')
    window.prksConfirmDestructive = vi.fn(async () => false)
    await again.get('[data-prks-role="stranded-title-discard"]').trigger('click')
    await flushPromises()
    expect(again.find('[data-prks-role="stranded-title"]').exists()).toBe(true)
    window.prksConfirmDestructive = vi.fn(async () => true)
    await again.get('[data-prks-role="stranded-title-discard"]').trigger('click')
    await flushPromises()
    expect(window.prksConfirmDestructive).toHaveBeenCalledWith({
      title: 'Discard this unsaved title?',
      message: 'The title is not saved in any other place.',
      confirmLabel: 'Discard',
    })
    expect(again.find('[data-prks-role="stranded-title"]').exists()).toBe(false)
    expect(pane.ui.passageTitleDraft).toBeUndefined()
    expect(pageLeaveGuard().held()).toEqual([])
  })

  it('keeps each changed title whose Passage another place deleted', async () => {
    const state = world([row({ title: 'Old' }), row({ id: 'PS-2', title: 'Two' }), row({ id: 'PS-3' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await view.get('.prks-work-passages__edit input').setValue('Mine')
    state.server = [row({ id: 'PS-2', title: 'Two' }), row({ id: 'PS-3' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Two"]').trigger('click')
    await view.get('.prks-work-passages__edit input').setValue('Second')
    state.server = [row({ id: 'PS-3' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    const kept = view.findAll('[data-prks-role="stranded-title"]')
    expect(kept.map((item) => item.get('.prks-work-passages__title').text())).toEqual(['Mine', 'Second'])
    window.prksConfirmDestructive = vi.fn(async () => true)
    await kept[0].get('[data-prks-role="stranded-title-discard"]').trigger('click')
    await flushPromises()
    expect(view.findAll('[data-prks-role="stranded-title"]').map((item) => item.get('.prks-work-passages__title').text())).toEqual(['Second'])
    expect(pageLeaveGuard().held()).toEqual(['passage-title:main'])
  })

  it('closes an unchanged title editor whose Passage another place deleted', async () => {
    const state = world([row({ title: 'Old' }), row({ id: 'PS-2' })])
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    state.server = [row({ id: 'PS-2' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect(view.find('input').exists()).toBe(false)
    expect(view.find('[data-prks-role="stranded-title"]').exists()).toBe(false)
  })

  it('does not show a deleted Passage again when the read after its answer fails', async () => {
    const remove = { op_id: 'op-del', entity_id: 'PS-1', entity_type: 'passage', op_type: 'DELETE_PASSAGE', status: 'pending', local_context: { work_id: WORK } }
    const state = world([row({ title: 'Gone' }), row({ id: 'PS-2', title: 'Kept' })], [remove])
    window.prksEffectiveWorkPassages = (rows, waiting) => (rows as PassageRow[]).filter((item) =>
      !waiting.some((op) => (op as { status: string }).status === 'pending' && (op as { entity_id: string }).entity_id === item.id))
    const view = open()
    await flushPromises()
    expect(view.text()).not.toContain('Gone')
    state.operations = [{ ...remove, status: 'acknowledged' }]
    state.server = null
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect(view.text()).toContain('PRKS could not read the saved Passages.')
    expect(view.text()).toContain('Kept')
    expect(view.text()).not.toContain('Gone')
  })

  it('reads the list again when another tab had an operation of the Work answered', async () => {
    const state = world([row()])
    const view = open()
    await flushPromises()
    state.server = [row({ title: 'Named elsewhere' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect(state.reads).toBe(2)
    expect(view.text()).toContain('Named elsewhere')
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'work' } } })
    await flushPromises()
    expect(state.reads).toBe(2)
  })

  it('reads the list again when this tab had an operation queued on a merged-away Work answered', async () => {
    const moved = { ...capture('PS-1', 'syncing'), local_context: { work_id: 'W-merged-away' } }
    const state = world([row({ title: 'Before', revision: 0 })], [moved])
    const view = open()
    await flushPromises()
    state.operations = []
    state.server = [row({ title: 'After', revision: 1 })]
    state.wake({ acknowledged: { code: 'ACKNOWLEDGED' }, operation: 'SET_PASSAGE_FIELDS', op: moved })
    await flushPromises()
    expect(state.reads).toBe(2)
    expect(view.text()).toContain('After')
  })

  it('still reads the list when a queue change arrives before the read that an answer in another tab asked for', async () => {
    const state = world([row()])
    const view = open()
    await flushPromises()
    state.server = [row({ title: 'Named elsewhere' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    state.wake()
    await flushPromises()
    expect(view.text()).toContain('Named elsewhere')
    state.wake()
    await flushPromises()
    expect(state.reads).toBe(3)
  })

  it('keeps the text of a refused capture with the reason until the user discards it', async () => {
    const refused = {
      op_id: 'op-PS-9', operation: 'CREATE_PASSAGE', entity_type: 'passage', entity_id: 'PS-9', status: 'conflict',
      payload: { quote: 'words the server refused', page_index_start: 2 },
      server_result: { code: 'SOURCE_CHANGED' }, local_context: { work_id: WORK },
    }
    const state = world([], [refused])
    const resolveConflict = vi.fn(async (_op: unknown, _choice: string) => {
      state.operations = []
    })
    window.prksSync!.resolveConflict = resolveConflict
    window.prksConfirmDestructive = vi.fn(async () => true)
    const view = open('')
    await flushPromises()
    const item = view.get('[data-prks-role="work-passage-refused"]')
    expect(item.text()).toContain('words the server refused')
    expect(item.text()).toContain('The file changed before the server recorded this capture')
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(0)
    await item.get('[data-prks-role="work-passage-refused-discard"]').trigger('click')
    await flushPromises()
    expect(resolveConflict).toHaveBeenCalledWith(refused, 'discard')
    expect(view.find('[data-prks-role="work-passage-refused"]').exists()).toBe(false)
  })

  it('says beside a refused capture that the device could not discard it', async () => {
    const refused = {
      op_id: 'op-PS-9', operation: 'CREATE_PASSAGE', entity_type: 'passage', entity_id: 'PS-9', status: 'conflict',
      payload: { quote: 'words the server refused', page_index_start: 2 },
      server_result: { code: 'SOURCE_CHANGED' }, local_context: { work_id: WORK },
    }
    const state = world([], [refused])
    window.prksSync!.resolveConflict = vi.fn(async () => {
      throw Object.assign(new Error('no transaction'), { prksLocalStoreCode: 'transaction_failed' })
    })
    window.prksConfirmDestructive = vi.fn(async () => true)
    const view = open('')
    await flushPromises()
    await view.get('[data-prks-role="work-passage-refused-discard"]').trigger('click')
    await flushPromises()
    const item = view.get('[data-prks-role="work-passage-refused"]')
    expect(item.text()).toContain('PRKS could not discard this capture. Try again.')

    window.prksSync!.resolveConflict = vi.fn(async () => {
      state.operations = []
      throw Object.assign(new Error('gone'), { prksLocalStoreCode: 'not_conflict' })
    })
    await item.get('[data-prks-role="work-passage-refused-discard"]').trigger('click')
    await flushPromises()
    expect(view.find('[data-prks-role="work-passage-refused"]').exists()).toBe(false)
    expect(view.text()).not.toContain('PRKS could not discard this capture.')
  })

  it('saves on the title and the revision the editor opened on, also after the row changed', async () => {
    const state = world([row({ title: 'Old' })])
    window.prksSavePassageTitleDurably = vi.fn(async () => null)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await view.get('input').setValue('Mine')
    state.server = [row({ title: 'Theirs', revision: 3 })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect((view.get('input').element as HTMLInputElement).value).toBe('Mine')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(window.prksSavePassageTitleDurably).toHaveBeenCalledWith('PS-1', 'Mine', { value: 'Old', revision: 2 }, WORK)
  })

  it('writes nothing once the pane shows another Work or the panel is gone', async () => {
    const state = world([row({ title: 'Old' })])
    window.prksSavePassageTitleDurably = vi.fn(async () => null)
    window.prksDeletePassageDurably = vi.fn(async () => null)
    let answer: (confirmed: boolean) => void = () => undefined
    window.prksConfirmDestructive = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve }))
    const view = open()
    await flushPromises()

    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await view.get('input').setValue('Mine')
    state.owner = { generation: 4, workId: WORK }
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(window.prksSavePassageTitleDurably).not.toHaveBeenCalled()

    expect(view.find('input').exists()).toBe(true)

    state.owner = { generation: 3, workId: WORK }
    await view.get('input').trigger('keydown', { key: 'Escape' })
    await view.get('button[aria-label="Delete Old"]').trigger('click')
    state.owner = { generation: 3, workId: 'W-2' }
    answer(true)
    await flushPromises()
    expect(window.prksDeletePassageDurably).not.toHaveBeenCalled()

    state.owner = { generation: 3, workId: WORK }
    await view.get('button[aria-label="Delete Old"]').trigger('click')
    view.unmount()
    answer(true)
    await flushPromises()
    expect(window.prksDeletePassageDurably).not.toHaveBeenCalled()
  })

  it('reads the list again when a file of the Work changed', async () => {
    const state = world([row()])
    const view = open()
    await flushPromises()
    state.server = [row({ current_page_label_start: 'v', current_page_label_end: 'v' })]
    state.sourceChanged('W-2')
    await flushPromises()
    expect(state.reads).toBe(1)
    state.sourceChanged(WORK)
    await flushPromises()
    expect(state.reads).toBe(2)
    expect(view.text()).toContain('Page iv (PDF 6) · Now page v')
  })

  it('asks the reader for a correction of one Passage and says what to do until the reader took it', async () => {
    const state = world([row()])
    let target = ''
    window.prksSetPdfPassageCorrection = vi.fn((_tab, _generation, _work, _asset, passageId) => {
      target = passageId
      return true
    })
    window.prksPdfPassageCorrection = () => target
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Capture the Passage “the quoted text” again"]').trigger('click')
    await flushPromises()
    expect(window.prksSetPdfPassageCorrection).toHaveBeenCalledWith('main', 3, WORK, 'AS-1', 'PS-1')
    expect(view.text()).toContain('Select the right text in the PDF and choose Save as Passage.')

    target = ''
    state.server = [row({ corrected_by: ['PS-2'] }), row({ id: 'PS-2', quote: 'the right text', corrects_passage_id: 'PS-1' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect(view.text()).not.toContain('Select the right text in the PDF')
    const lines = view.findAll('[data-prks-role="work-passage"]').map((item) => item.text())
    expect(lines[0]).toContain('A later capture corrects this one')
    expect(lines[1]).toContain('Corrects an earlier capture')
  })

  it('copies the whole text of a refused capture through the shared helper and says when it cannot', async () => {
    const quote = 'word '.repeat(100).trim()
    world([], [{
      op_id: 'op-PS-9', operation: 'CREATE_PASSAGE', entity_type: 'passage', entity_id: 'PS-9', status: 'conflict',
      payload: { quote, page_index_start: 2 }, server_result: { code: 'SOURCE_CHANGED' }, local_context: { work_id: WORK },
    }])
    const copy = vi.fn(async () => undefined)
    window.prksCopyTextToClipboard = copy
    const view = open('')
    await flushPromises()
    const status = view.findAll('[role="status"]').at(-1)!.element
    expect(status.textContent).toBe('')
    await view.get('[data-prks-role="work-passage-refused-copy"]').trigger('click')
    await flushPromises()
    expect(copy).toHaveBeenCalledWith(quote)
    expect(view.text()).toContain('Text copied.')
    expect(status.isConnected && status.textContent).toBe('Text copied.')
    copy.mockRejectedValueOnce(new Error('refused'))
    await view.get('[data-prks-role="work-passage-refused-copy"]').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('PRKS could not copy the text.')
  })

  it('asks the reader for a region, says what to do while it waits and says when the reader cannot', async () => {
    world([row()])
    let done: (outcome: string) => void = () => undefined
    window.prksBeginPdfPassageRegion = vi.fn(() => new Promise<string>((resolve) => { done = resolve }))
    const view = open()
    await flushPromises()
    await view.get('[data-prks-role="work-passage-region"]').trigger('click')
    await flushPromises()
    expect(window.prksBeginPdfPassageRegion).toHaveBeenCalledWith('main', 3, WORK, 'AS-1', expect.any(Function))
    expect(view.text()).toContain('Drag a rectangle on the page in the PDF. Esc cancels.')
    done('saved')
    await flushPromises()
    expect(view.text()).not.toContain('Drag a rectangle')

    await view.get('[data-prks-role="work-passage-region"]').trigger('click')
    done('unavailable')
    await flushPromises()
    expect(view.text()).toContain('The reader does not show this file now.')
  })

  it('ends a region pick from the card, also without a keyboard', async () => {
    world([row()])
    let done: (outcome: string) => void = () => undefined
    window.prksBeginPdfPassageRegion = vi.fn(() => new Promise<string>((resolve) => { done = resolve }))
    window.prksCancelPdfPassageRegion = vi.fn(() => { done('cancelled'); return true })
    const view = open()
    await flushPromises()
    expect(view.find('[data-prks-role="work-passage-region-cancel"]').exists()).toBe(false)
    await view.get('[data-prks-role="work-passage-region"]').trigger('click')
    await flushPromises()
    await view.get('[data-prks-role="work-passage-region-cancel"]').trigger('click')
    await flushPromises()
    expect(window.prksCancelPdfPassageRegion).toHaveBeenCalledWith('main', 3, WORK, 'AS-1')
    expect(view.text()).not.toContain('Drag a rectangle')
    expect(view.find('[data-prks-role="work-passage-region-cancel"]').exists()).toBe(false)
  })

  it('offers no Cancel once the rectangle is picked, and no second region until the text is saved', async () => {
    world([row()])
    let done: (outcome: string) => void = () => undefined
    let picked: () => void = () => undefined
    window.prksBeginPdfPassageRegion = vi.fn((_tab, _generation, _work, _asset, onPicked?: () => void) => {
      picked = onPicked ?? (() => undefined)
      return new Promise<string>((resolve) => { done = resolve })
    })
    const view = open()
    await flushPromises()
    await view.get('[data-prks-role="work-passage-region"]').trigger('click')
    await flushPromises()
    expect(view.find('[data-prks-role="work-passage-region-cancel"]').exists()).toBe(true)
    picked()
    await flushPromises()
    expect(view.find('[data-prks-role="work-passage-region-cancel"]').exists()).toBe(false)
    expect(view.text()).not.toContain('Drag a rectangle')
    expect(view.get('[data-prks-role="work-passage-region"]').attributes('disabled')).toBeDefined()
    done('saved')
    await flushPromises()
    expect(view.get('[data-prks-role="work-passage-region"]').attributes('disabled')).toBeUndefined()
  })

  it('offers a region only when the pane has a PDF', async () => {
    world([row()])
    const view = open('')
    await flushPromises()
    expect(view.find('[data-prks-role="work-passage-region"]').exists()).toBe(false)
  })

  it('ends a correction when its Passage left the list', async () => {
    const state = world([row()])
    let target = 'PS-1'
    window.prksSetPdfPassageCorrection = vi.fn((_tab, _generation, _work, _asset, passageId) => {
      target = passageId
      return true
    })
    window.prksPdfPassageCorrection = () => target
    const view = open()
    await flushPromises()
    expect(view.text()).toContain('Select the right text in the PDF')
    expect(window.prksSetPdfPassageCorrection).not.toHaveBeenCalled()
    state.server = []
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect(window.prksSetPdfPassageCorrection).toHaveBeenLastCalledWith('main', 3, WORK, 'AS-1', '')
    expect(target).toBe('')
  })

  it('keeps a correction while the list cannot be read', async () => {
    world(null)
    window.prksSetPdfPassageCorrection = vi.fn(() => true)
    window.prksPdfPassageCorrection = () => 'PS-1'
    open()
    await flushPromises()
    expect(window.prksSetPdfPassageCorrection).not.toHaveBeenCalled()
  })

  it('stops a correction on Cancel and offers one only for the file the reader shows', async () => {
    world([row(), row({ id: 'PS-2', asset_id: 'AS-2', quote: 'other file' })])
    let target = ''
    window.prksSetPdfPassageCorrection = vi.fn((_tab, _generation, _work, _asset, passageId) => {
      target = passageId
      return true
    })
    window.prksPdfPassageCorrection = () => target
    const view = open()
    await flushPromises()
    expect(view.find('button[aria-label="Capture the Passage “other file” again"]').exists()).toBe(false)
    await view.get('button[aria-label="Capture the Passage “the quoted text” again"]').trigger('click')
    await flushPromises()
    await view.get('[data-prks-role="work-passage-correction-cancel"]').trigger('click')
    await flushPromises()
    expect(window.prksSetPdfPassageCorrection).toHaveBeenLastCalledWith('main', 3, WORK, 'AS-1', '')
    expect(view.text()).not.toContain('Select the right text in the PDF')
  })

  it('offers a correction of a Passage whose file was replaced, and no page for it', async () => {
    world([row({ source_state: 'replaced' })])
    const view = open()
    await flushPromises()
    expect(view.find('button[aria-label="Capture the Passage “the quoted text” again"]').exists()).toBe(true)
    expect(view.find('button[aria-label^="Go to the page of the Passage “the quoted text”"]').exists()).toBe(false)
  })

  it('shows the page in the pane that owns the Work', async () => {
    world([row()])
    window.prksShowWorkPdfPage = vi.fn(() => true)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label^="Go to the page of the Passage “the quoted text”"]').trigger('click')
    expect(window.prksShowWorkPdfPage).toHaveBeenCalledWith('main', 3, WORK, 'AS-1', 5, expect.any(Object))
    expect(view.findAll('[role="status"]').map((status) => status.text()).filter(Boolean)).toEqual([])
  })

  it('offers the page only for a Passage of the file the reader shows', async () => {
    world([row(), row({ id: 'PS-2', asset_id: 'AS-2', quote: 'from the other file' })])
    const view = open()
    await flushPromises()
    expect(view.find('button[aria-label^="Go to the page of the Passage “the quoted text”"]').exists()).toBe(true)
    expect(view.find('button[aria-label^="Go to the page of the Passage “from the other file”"]').exists()).toBe(false)
  })

  it('says so when the reader cannot show the page', async () => {
    world([row()])
    window.prksShowWorkPdfPage = vi.fn(() => false)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label^="Go to the page of the Passage “the quoted text”"]').trigger('click')
    expect(view.get('[role="status"]').text()).toBe('The reader does not show this file now.')
  })

  it('keeps a title draft on the owning pane when the panel shows another pane and comes back', async () => {
    const state = world([row({ title: 'Old' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = (tabId: string) => (tabId === 'main' ? pane : null)
    window.prksSavePassageTitleDurably = vi.fn(async () => null)
    const first = open()
    await flushPromises()
    await first.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await first.get('input').setValue('Mine')
    first.unmount()
    state.server = [row({ title: 'Changed elsewhere', revision: 3 })]
    const again = open()
    await flushPromises()
    expect((again.get('input').element as HTMLInputElement).value).toBe('Mine')
    await again.get('form').trigger('submit')
    await flushPromises()
    expect(window.prksSavePassageTitleDurably).toHaveBeenCalledWith('PS-1', 'Mine', { value: 'Old', revision: 2 }, WORK)
    again.unmount()
    const closed = open()
    await flushPromises()
    expect(closed.find('input').exists()).toBe(false)
  })

  it('ends a held title draft when its Save ends after the panel showed another pane', async () => {
    world([row({ title: 'Old' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    const saves: Array<(value: null) => void> = []
    window.prksSavePassageTitleDurably = vi.fn(() => new Promise<null>((resolve) => { saves.push(resolve) }))
    const first = open()
    await flushPromises()
    await first.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await first.get('input').setValue('Mine')
    await first.get('form').trigger('submit')
    await flushPromises()
    first.unmount()
    saves[0](null)
    await flushPromises()
    expect(pane.ui.passageTitleDraft).toBeUndefined()
    const again = open()
    await flushPromises()
    expect(again.find('input').exists()).toBe(false)
  })

  it('keeps a later title draft when an earlier Save of the same Passage ends', async () => {
    world([row({ title: 'Old' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    const saves: Array<(value: null) => void> = []
    window.prksSavePassageTitleDurably = vi.fn(() => new Promise<null>((resolve) => { saves.push(resolve) }))
    const first = open()
    await flushPromises()
    await first.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await first.get('input').setValue('Mine')
    await first.get('form').trigger('submit')
    await flushPromises()
    first.unmount()
    const again = open()
    await flushPromises()
    await again.get('input').setValue('Mine, longer')
    saves[0](null)
    await flushPromises()
    expect((again.get('input').element as HTMLInputElement).value).toBe('Mine, longer')
    expect((pane.ui.passageTitleDraft as { value: string }).value).toBe('Mine, longer')
  })

  it('warns before a reload while a changed title waits, also with the panel gone', async () => {
    world([row({ title: 'Old' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    const first = open()
    await flushPromises()
    await first.get('button[aria-label="Edit the title of Old"]').trigger('click')
    expect(pageLeaveGuard().held()).toEqual([])
    await first.get('input').setValue('Mine')
    expect(pageLeaveGuard().held()).toEqual(['passage-title:main'])
    first.unmount()
    expect(pageLeaveGuard().held()).toEqual(['passage-title:main'])
    const again = open()
    await flushPromises()
    await again.get('input').setValue('Old')
    expect(pageLeaveGuard().held()).toEqual([])
    await again.get('input').setValue('Mine')
    await again.get('form button.prks-btn--ghost').trigger('click')
    expect(pageLeaveGuard().held()).toEqual([])
  })

  it('does not warn for a held title once its pane shows another route', async () => {
    world([row({ title: 'Old' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await view.get('input').setValue('Mine')
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    view.unmount()
    pane.generation = 4
    const later = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(later)
    expect(later.defaultPrevented).toBe(false)
  })

  it('keeps a held title draft when the remounted panel cannot read the list', async () => {
    const state = world([row({ title: 'Old' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    window.prksSavePassageTitleDurably = vi.fn(async () => null)
    const first = open()
    await flushPromises()
    await first.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await first.get('input').setValue('Mine')
    first.unmount()
    state.server = null
    const again = open()
    await flushPromises()
    expect(again.text()).toContain('PRKS could not read the saved Passages.')
    expect(pane.ui.passageTitleDraft).toMatchObject({ passageId: 'PS-1', value: 'Mine', base: { title: 'Old', revision: 2 } })
    expect(again.find('[data-prks-role="stranded-title"]').exists()).toBe(false)
    state.server = [row({ title: 'Old' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    expect((again.get('input').element as HTMLInputElement).value).toBe('Mine')
    await again.get('form').trigger('submit')
    await flushPromises()
    expect(window.prksSavePassageTitleDurably).toHaveBeenCalledWith('PS-1', 'Mine', { value: 'Old', revision: 2 }, WORK)
  })

  it('drops a held title draft of another pane generation', async () => {
    world([row({ title: 'Old' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    const first = open()
    await flushPromises()
    await first.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await first.get('input').setValue('Mine')
    first.unmount()
    pane.generation = 4
    const again = mount(WorkPassagesSection, {
      props: { workId: WORK, ownerTabId: 'main', ownerGeneration: 4, fileAssetId: 'AS-1' },
      attachTo: document.body,
    })
    await flushPromises()
    expect(again.find('input').exists()).toBe(false)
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

  it('shows the whole quote with its line breaks, also of a replaced file', async () => {
    const quote = `First line of the paragraph.\n${'word '.repeat(80)}last words`
    world([row({ quote, source_state: 'replaced' }), row({ id: 'PS-2' })])
    const view = open()
    await flushPromises()
    const [long, short] = view.findAll('[data-prks-role="work-passage"]')
    expect(long.get('.passage-quote__preview').text().length).toBeLessThan(300)
    const whole = long.get('details')
    expect(whole.get('summary').text()).toBe('Show the whole quote')
    expect((whole.get('[data-prks-role="whole-quote"]').element as HTMLElement).textContent).toBe(quote)
    expect(short.find('details').exists()).toBe(false)
  })

  it('finds literal text beyond previews, current page labels and titles in this Work only', async () => {
    world([
      row({ title: 'Creeks', quote: 'word '.repeat(75) + 'Oyster\nbeds (A)' }),
      row({ id: 'PS-2', title: 'Fieldwork', current_page_label_start: 'B-22', current_page_label_end: 'B-22' }),
      row({ id: 'PS-3', title: 'Notes' }),
      row({ id: 'PS-4', title: 'Spread', page_index_start: 1, page_index_end: 2, page_label_start: '', page_label_end: 'C-7' }),
    ])
    const view = open()
    await flushPromises()
    const search = view.get('input[type="search"]')
    const results = () => view.findAll('[data-prks-role="work-passage"]')
    await search.setValue(' oyster beds (a) ')
    expect(results()).toHaveLength(1)
    expect(view.get('.passage-quote__preview mark').text()).toBe('Oyster beds (A)')
    expect(view.get('[data-prks-role="whole-quote"] mark').text()).toBe('Oyster\nbeds (A)')
    await search.setValue('b-22')
    expect(results()).toHaveLength(1)
    expect(results()[0].text()).toContain('Fieldwork')
    window.prksShowWorkPdfPage = vi.fn(() => true)
    await search.trigger('keydown', { key: 'Enter' })
    expect(window.prksShowWorkPdfPage).toHaveBeenCalledOnce()
    await search.setValue('o')
    await search.trigger('keydown', { key: 'Enter' })
    expect(window.prksShowWorkPdfPage).toHaveBeenCalledOnce()
    await search.setValue('c-7')
    expect(results()).toHaveLength(1)
    expect(results()[0].text()).toContain('Spread')
    await search.setValue('.*')
    expect(results()).toHaveLength(0)
    await search.trigger('keydown', { key: 'Escape' })
    expect(results()).toHaveLength(4)
    await search.setValue('creeks')
    await view.get('button[aria-label="Edit the title of Creeks"]').trigger('click')
    await flushPromises()
    const input = view.get('.prks-work-passages__edit input')
    await input.setValue('Unsaved')
    await search.setValue('Notes')
    expect(results()).toHaveLength(2)
    expect((input.element as HTMLInputElement).value).toBe('Unsaved')
    await view.setProps({ workId: 'W-2' })
    await flushPromises()
    expect(view.find('input[type="search"]').exists() && (view.get('input[type="search"]').element as HTMLInputElement).value).toBeFalsy()
  })

  it('keeps the focused search field when a change elsewhere leaves fewer than three Passages', async () => {
    const state = world([row({ title: 'Creeks' }), row({ id: 'PS-2', title: 'Fieldwork' }), row({ id: 'PS-3', title: 'Notes' })])
    const view = open()
    await flushPromises()
    const search = view.get('input[type="search"]')
    ;(search.element as HTMLInputElement).focus()
    await search.setValue('notes')
    state.server = [row({ title: 'Creeks' }), row({ id: 'PS-3', title: 'Notes' })]
    state.wake({ relayed: { acknowledged: true, op: { entity_type: 'passage' } } })
    await flushPromises()
    await search.trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(2)
    expect(document.activeElement).toBe(view.find('input[type="search"]').element)
    view.unmount()
  })

  it('copies the original quote from its preview and reports a failed retry', async () => {
    const quote = 'Opening line\n' + 'word '.repeat(90) + 'end'
    world([row({ quote, title: 'Creeks' })])
    const view = open()
    await flushPromises()
    const write = vi.fn(async () => undefined)
    window.prksCopyTextToClipboard = write
    const button = view.get('[data-prks-role="copy-quote"]')
    await button.trigger('click')
    await flushPromises()
    expect(write).toHaveBeenCalledWith(quote)
    expect(view.text()).toContain('Copied')
    delete window.prksCopyTextToClipboard
    await button.trigger('click')
    await flushPromises()
    expect(view.text()).toContain('Copy failed')
  })

  it('asks before a changed title gives way to the editor of another Passage', async () => {
    world([row({ title: 'Old' }), row({ id: 'PS-2', title: 'Other' })])
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await view.get('input').setValue('Mine')
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    await view.get('button[aria-label="Edit the title of Other"]').trigger('click')
    await flushPromises()
    expect(window.prksConfirmUnsavedRouteLeave).toHaveBeenCalledWith({
      message: 'Your unsaved Passage title will be discarded.',
    })
    expect((view.get('input').element as HTMLInputElement).value).toBe('Mine')
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => true)
    await view.get('button[aria-label="Edit the title of Other"]').trigger('click')
    await flushPromises()
    expect((view.get('input').element as HTMLInputElement).value).toBe('Other')
  })

  it('keeps the title editor fixed while its Save waits, also in a panel mounted again', async () => {
    world([row({ title: 'Old' })])
    const pane = { generation: 3, ui: {} as Record<string, unknown> }
    window.prksGetTabContext = () => pane
    let done: (value: null) => void = () => undefined
    window.prksSavePassageTitleDurably = vi.fn(() => new Promise<null>((resolve) => { done = resolve }))
    const first = open()
    await flushPromises()
    await first.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await first.get('input').setValue('New')
    await first.get('form').trigger('submit')
    await flushPromises()
    first.unmount()
    const again = open()
    await flushPromises()
    expect((again.get('input').element as HTMLInputElement).readOnly).toBe(true)
    await again.get('form').trigger('submit')
    await flushPromises()
    expect(window.prksSavePassageTitleDurably).toHaveBeenCalledTimes(1)
    done(null)
    await flushPromises()
    expect(again.find('input').exists()).toBe(false)
  })

  it('takes a title as long as the store takes, counted in characters', async () => {
    world([row({ title: 'Old' })])
    window.prksSavePassageTitleDurably = vi.fn(async () => null)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    const field = view.get('input')
    expect(field.attributes('maxlength')).toBeUndefined()
    await field.setValue('😀'.repeat(240))
    expect(view.find('[data-prks-role="title-too-long"]').exists()).toBe(false)
    await field.setValue(`${'😀'.repeat(240)}  `)
    expect(view.find('[data-prks-role="title-too-long"]').exists()).toBe(false)
    await field.setValue('😀'.repeat(241))
    expect(view.get('[data-prks-role="title-too-long"]').text()).toBe('The title is too long. Make it shorter.')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(window.prksSavePassageTitleDurably).not.toHaveBeenCalled()
  })

  it('keeps the title editor fixed while its Save waits', async () => {
    world([row({ title: 'Old' }), row({ id: 'PS-2', title: 'Other' })])
    let done: (value: null) => void = () => undefined
    window.prksSavePassageTitleDurably = vi.fn(() => new Promise<null>((resolve) => { done = resolve }))
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Edit the title of Old"]').trigger('click')
    await view.get('input').setValue('New')
    await view.get('form').trigger('submit')
    await flushPromises()
    const field = view.get('input')
    expect((field.element as HTMLInputElement).readOnly).toBe(true)
    await field.trigger('keydown', { key: 'Escape' })
    expect(view.find('input').exists()).toBe(true)
    const other = view.get('button[aria-label="Edit the title of Other"]')
    expect((other.element as HTMLButtonElement).disabled).toBe(true)
    await other.trigger('click')
    expect((view.get('input').element as HTMLInputElement).value).toBe('New')
    done(null)
    await flushPromises()
    expect(window.prksSavePassageTitleDurably).toHaveBeenCalledTimes(1)
    expect(view.find('input').exists()).toBe(false)
  })

  it('keeps the editor open and names the refusal in catalog text, never in the text of the store', async () => {
    const refusal = (code?: string) => Object.assign(new Error('text of the store'), code ? { prksLocalStoreCode: code } : {})
    const shown: string[] = []
    for (const code of ['scope_busy', 'entity_deleted', 'dependency_failed', 'invalid_envelope', 'other', undefined]) {
      world([row()])
      window.prksSavePassageTitleDurably = vi.fn(async () => { throw refusal(code) })
      const view = open()
      await flushPromises()
      await view.get('button[aria-label="Edit the title of the Passage “the quoted text”"]').trigger('click')
      await view.get('form').trigger('submit')
      await flushPromises()
      shown.push(view.get('[role="status"]').text())
      expect(view.find('input').exists()).toBe(true)
      view.unmount()
    }
    expect(shown).toEqual([
      'An earlier change of this title is syncing or needs your decision.',
      'PRKS is deleting what this change names.',
      'A change that this one needs was not saved on the server.',
      'PRKS cannot save this as it is.',
      'The title was not saved.',
      'The title was not saved.',
    ])
  })

  it('names a refused deletion in catalog text', async () => {
    world([row()])
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksDeletePassageDurably = vi.fn(async () => {
      throw Object.assign(new Error('text of the store'), { prksLocalStoreCode: 'unknown' })
    })
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Delete the Passage “the quoted text”"]').trigger('click')
    await flushPromises()
    expect(view.get('[role="status"]').text()).toBe('The Passage was not deleted.')
  })

  it('locks competing writes from the link count through deletion and identifies only the active action', async () => {
    world([row({ title: 'Old', corrected_by: ['PS-2'] }), row({ id: 'PS-2', title: 'Other' })])
    let counted!: (count: number) => void
    let removed!: () => void
    vi.mocked(countLinkingProjects).mockReturnValueOnce(new Promise((resolve) => { counted = resolve }))
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksDeletePassageDurably = vi.fn(() => new Promise<null>((resolve) => { removed = () => resolve(null) }))
    const view = open()
    await flushPromises()
    const remove = view.get('button[aria-label="Delete Old"]')
    const other = view.get('button[aria-label="Delete Other"]')
    const links = view.get('[data-prks-role="work-passage-move-links"]')
    const announced = () => view.findAll('[role="status"]').at(-1)!.text()
    expect(announced()).toBe('')
    await remove.trigger('click')
    expect(view.text()).toContain('Checking project links')
    expect(announced()).toBe('Checking project links…')
    expect(remove.attributes('aria-busy')).toBe('true')
    expect(other.attributes('disabled')).toBeDefined()
    expect(links.attributes('aria-busy')).toBeUndefined()
    expect(links.attributes('disabled')).toBeDefined()
    expect(view.get('[aria-label="Capture Other again"]').attributes('disabled')).toBeDefined()
    await other.trigger('click')
    expect(window.prksConfirmDestructive).not.toHaveBeenCalled()
    counted(2)
    await flushPromises()
    expect(window.prksConfirmDestructive).toHaveBeenCalledTimes(1)
    expect(view.text()).toContain('Deleting passage')
    expect(announced()).toBe('Deleting passage…')
    expect(other.attributes('disabled')).toBeDefined()
    removed()
    await flushPromises()
    expect(announced()).toBe('')
    expect(other.attributes('disabled')).toBeUndefined()
  })

  it('says how many Research Projects lose their links when the Passage is deleted', async () => {
    world([row()])
    const asked: string[] = []
    window.prksConfirmDestructive = vi.fn(async (options: { message: string }) => {
      asked.push(options.message)
      return false
    })
    const view = open()
    await flushPromises()
    const remove = view.get('button[aria-label="Delete the Passage “the quoted text”"]')
    vi.mocked(countLinkingProjects).mockResolvedValueOnce(2)
    await remove.trigger('click')
    await flushPromises()
    vi.mocked(countLinkingProjects).mockResolvedValueOnce(null)
    await remove.trigger('click')
    await flushPromises()
    vi.mocked(countLinkingProjects).mockRejectedValueOnce(new Error('offline'))
    await remove.trigger('click')
    await flushPromises()
    expect(countLinkingProjects).toHaveBeenCalledWith('passage', 'PS-1')
    const unknown =
      'PRKS deletes the Passage “the quoted text” and any link to it in a Research Project. The file and its annotations do not change.'
    expect(asked).toEqual([
      'PRKS deletes the Passage “the quoted text” and its links in 2 Research Projects. The file and its annotations do not change.',
      unknown,
      unknown,
    ])
  })

  it('says how many Arguments lose the quote when the Passage is deleted', async () => {
    world([row()])
    window.fetchArguments = async () => [
      { id: 'A-1', sources: [{ passage_id: null }, { passage_id: 'PS-1' }] }, { id: 'A-2', sources: [{ passage_id: 'PS-9' }] }, { id: 'A-3' }]
    window.prksConfirmDestructive = vi.fn(async () => false)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Delete the Passage “the quoted text”"]').trigger('click')
    await flushPromises()
    expect(window.prksConfirmDestructive).toHaveBeenCalledWith(expect.objectContaining({ message:
      'PRKS deletes the Passage “the quoted text”. The file and its annotations do not change. ' +
      '1 Argument or Stance quotes it: that source keeps its file and pages, without the quote.' }))
    delete window.fetchArguments
  })

  it('asks nothing once the panel left the Work while the links were counted', async () => {
    world([row()])
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksDeletePassageDurably = vi.fn(async () => null)
    let count: (value: number) => void = () => {}
    vi.mocked(countLinkingProjects).mockReturnValueOnce(new Promise((resolve) => { count = resolve }))
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Delete the Passage “the quoted text”"]').trigger('click')
    view.unmount()
    count(0)
    await flushPromises()
    expect(window.prksConfirmDestructive).not.toHaveBeenCalled()
    expect(window.prksDeletePassageDurably).not.toHaveBeenCalled()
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
      message: 'PRKS deletes the Passage “the quoted text”. The file and its annotations do not change.',
      confirmLabel: 'Delete Passage',
    })
    expect(window.prksDeletePassageDurably).not.toHaveBeenCalled()
    window.prksConfirmDestructive = vi.fn(async () => true)
    await remove.trigger('click')
    await flushPromises()
    expect(window.prksDeletePassageDurably).toHaveBeenCalledWith('PS-1', { work_id: WORK, label: 'the quoted text' })
  })

  describe('moving Research Project links to a correction', () => {
    const reference = (linkId: string, project: string, question: string | null = null): ProjectReference => ({
      link_id: linkId, role: 'supports', question_id: question ? 'RQ-1' : null, question_statement: question,
      question_kind: question ? 'question' : null, project_id: `RP-${linkId}`, project_title: project, project_state: 'active',
    })
    const corrected = () => [
      row({ corrected_by: ['PS-2'] }),
      row({ id: 'PS-2', title: 'Right', quote: 'the right text', corrects_passage_id: 'PS-1', page_index_start: 6 }),
    ]

    it('selects and clears all links without moving anything until confirmation', async () => {
      world(corrected())
      const links = [reference('1', 'Estuary'), reference('2', 'Coast'), reference('3', 'Marsh')]
      vi.mocked(passageLinks).mockResolvedValue(links)
      const view = open()
      await flushPromises()
      await view.get('[data-prks-role="work-passage-move-links"]').trigger('click')
      await flushPromises()
      const all = view.get('[data-prks-role="toggle-links"]')
      const confirm = view.get('[data-prks-role="work-passage-move-confirm"]')
      const choices = view.findAll('[data-prks-role="work-passage-move-choice"] input')
      await choices[1].setValue(true)
      expect(view.text()).toContain('1 selected')
      await all.trigger('click')
      expect(view.text()).toContain('3 selected')
      expect(all.text()).toBe('Clear all links')
      await all.trigger('click')
      expect(confirm.attributes('disabled')).toBeDefined()
      expect(view.text()).toContain('0 selected')
      await all.trigger('click')
      await choices[1].setValue(false)
      expect(moveLinksToCorrection).not.toHaveBeenCalled()
      await confirm.trigger('click')
      await flushPromises()
      expect(moveLinksToCorrection).toHaveBeenCalledWith([links[0], links[2]], 'PS-2', expect.anything())
    })

    it('moves only the links the researcher chose, after the confirmation', async () => {
      world(corrected())
      const links = [reference('RL-1', 'Benjamin'), reference('RL-2', 'Kafka', 'Said?')]
      vi.mocked(passageLinks).mockResolvedValueOnce(links)
      const view = open()
      await flushPromises()
      const rows = view.findAll('[data-prks-role="work-passage"]')
      expect(rows[1].find('[data-prks-role="work-passage-move-links"]').exists()).toBe(false)
      await rows[0].get('button[aria-label="Move Research Project links of the Passage “the quoted text” to its correction"]').trigger('click')
      await flushPromises()
      expect(passageLinks).toHaveBeenCalledWith('PS-1', false)
      const choices = view.findAll('[data-prks-role="work-passage-move-choice"]')
      expect(choices.map((choice) => choice.text())).toEqual(['Benjamin · Supports', 'Kafka · Said? · Supports'])
      expect(view.text()).toContain('Choose the Research Project links that move to the correction “Right”.')
      const confirm = view.get('[data-prks-role="work-passage-move-confirm"]')
      expect(confirm.attributes('disabled')).toBeDefined()
      await choices[1].get('input').setValue(true)
      await confirm.trigger('click')
      await flushPromises()
      expect(moveLinksToCorrection).toHaveBeenCalledTimes(1)
      expect(moveLinksToCorrection).toHaveBeenCalledWith([links[1]], 'PS-2', {
        label: 'Right', kind: null, passage: expect.objectContaining({ title: 'Right', work_title: 'Book', page_index_start: 6 }),
      })
      expect(view.find('[data-prks-role="work-passage-move"]').exists()).toBe(false)
      expect(view.text()).toContain('1 Research Project link moves to the correction.')
    })

    it('reads the links of a capture that waits from the queue alone', async () => {
      world([row({ corrected_by: ['PS-2'], pending: true }),
        row({ id: 'PS-2', title: 'Right', quote: 'the right text', corrects_passage_id: 'PS-1' })])
      vi.mocked(passageLinks).mockClear()
      vi.mocked(passageLinks).mockResolvedValueOnce([reference('RL-1', 'Benjamin')])
      const view = open()
      await flushPromises()
      await view.get('[data-prks-role="work-passage-move-links"]').trigger('click')
      await flushPromises()
      expect(passageLinks).toHaveBeenCalledWith('PS-1', true)
    })

    it('moves nothing on Cancel', async () => {
      world(corrected())
      vi.mocked(passageLinks).mockResolvedValueOnce([reference('RL-1', 'Benjamin')])
      vi.mocked(moveLinksToCorrection).mockClear()
      const view = open()
      await flushPromises()
      await view.get('[data-prks-role="work-passage-move-links"]').trigger('click')
      await flushPromises()
      await view.get('[data-prks-role="work-passage-move-choice"] input').setValue(true)
      await view.get('[data-prks-role="work-passage-move-cancel"]').trigger('click')
      expect(view.find('[data-prks-role="work-passage-move"]').exists()).toBe(false)
      expect(moveLinksToCorrection).not.toHaveBeenCalled()
    })

    it('says when no link waits for a move, when the links cannot be read and when the move fails', async () => {
      world(corrected())
      const view = open()
      await flushPromises()
      const action = view.get('[data-prks-role="work-passage-move-links"]')
      vi.mocked(passageLinks).mockResolvedValueOnce([])
      await action.trigger('click')
      await flushPromises()
      expect(view.text()).toContain('No Research Project links to this Passage.')
      vi.mocked(passageLinks).mockRejectedValueOnce(new Error('offline'))
      await action.trigger('click')
      await flushPromises()
      expect(view.text()).toContain('PRKS could not read the Research Project links of this Passage.')
      vi.mocked(passageLinks).mockResolvedValueOnce([reference('RL-1', 'Benjamin')])
      vi.mocked(moveLinksToCorrection).mockRejectedValueOnce(new Error('store text'))
      await action.trigger('click')
      await flushPromises()
      await view.get('[data-prks-role="work-passage-move-choice"] input').setValue(true)
      await view.get('[data-prks-role="work-passage-move-confirm"]').trigger('click')
      await flushPromises()
      expect(view.text()).toContain('PRKS could not move the links. None of them moved.')
      expect(view.text()).not.toContain('store text')
      vi.mocked(passageLinks).mockResolvedValueOnce([reference('RL-1', 'Benjamin'), reference('RL-2', 'Hannah')])
      vi.mocked(moveLinksToCorrection).mockRejectedValueOnce(Object.assign(
        new Error('This Research Project is being deleted, so it cannot be moved.'), { prksLocalStoreCode: 'entity_deleted' }))
      // The open chooser replaces the row's tools until it is cancelled.
      expect(view.find('[data-prks-role="work-passage-move-links"]').exists()).toBe(false)
      await view.get('[data-prks-role="work-passage-move-cancel"]').trigger('click')
      await view.get('[data-prks-role="work-passage-move-links"]').trigger('click')
      await flushPromises()
      for (const input of view.findAll('[data-prks-role="work-passage-move-choice"] input')) await input.setValue(true)
      await view.get('[data-prks-role="work-passage-move-confirm"]').trigger('click')
      await flushPromises()
      expect(view.text()).toContain(
        'None of the chosen links moved. This Research Project is being deleted, so it cannot be moved.')
    })

    it('keeps the outcome of a move on screen while a search hides its Passage', async () => {
      world([...corrected(), row({ id: 'PS-3', title: 'Other', quote: 'another text' })])
      const view = open()
      await flushPromises()
      const search = view.get('input[type="search"]')
      const action = view.get('[data-prks-role="work-passage-move-links"]')
      let read: (links: ProjectReference[]) => void = () => undefined
      vi.mocked(passageLinks).mockImplementationOnce(() => new Promise((resolve) => { read = resolve }))
      await action.trigger('click')
      await search.setValue('other')
      read([])
      await flushPromises()
      expect(view.text()).toContain('No Research Project links to this Passage.')
      await search.setValue('another')
      expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(1)
      expect(view.text()).not.toContain('No Research Project links to this Passage.')
      await search.setValue('')
      vi.mocked(passageLinks).mockResolvedValueOnce([reference('RL-1', 'Benjamin')])
      await view.get('[data-prks-role="work-passage-move-links"]').trigger('click')
      await flushPromises()
      await view.get('[data-prks-role="work-passage-move-choice"] input').setValue(true)
      await search.setValue('other')
      await view.get('[data-prks-role="work-passage-move-confirm"]').trigger('click')
      await flushPromises()
      expect(view.text()).toContain('1 Research Project link moves to the correction.')
    })

    it('asks which correction takes the links when the Passage has several', async () => {
      world([
        row({ corrected_by: ['PS-2', 'PS-3'] }),
        row({ id: 'PS-2', title: 'Right', corrects_passage_id: 'PS-1' }),
        row({ id: 'PS-3', title: 'Better', corrects_passage_id: 'PS-1' }),
      ])
      vi.mocked(passageLinks).mockResolvedValueOnce([reference('RL-1', 'Benjamin')])
      vi.mocked(moveLinksToCorrection).mockClear()
      const view = open()
      await flushPromises()
      await view.get('[data-prks-role="work-passage-move-links"]').trigger('click')
      await flushPromises()
      const to = view.get('[data-prks-role="work-passage-move-to"]')
      expect(to.findAll('label').map((label) => label.text())).toEqual(['Right', 'Better'])
      await to.get('input[value="PS-3"]').setValue(true)
      await view.get('[data-prks-role="work-passage-move-choice"] input').setValue(true)
      await view.get('[data-prks-role="work-passage-move-confirm"]').trigger('click')
      await flushPromises()
      expect(vi.mocked(moveLinksToCorrection).mock.calls[0][1]).toBe('PS-3')
    })
  })
})
