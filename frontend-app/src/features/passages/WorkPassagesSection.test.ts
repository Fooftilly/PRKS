import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../projects/records', () => ({
  countLinkingProjects: vi.fn(async () => 0),
  passageLinks: vi.fn(async () => []),
  moveLinksToCorrection: vi.fn(async () => undefined),
}))
import WorkPassagesSection from './WorkPassagesSection.vue'
import { countLinkingProjects, moveLinksToCorrection, passageLinks } from '../projects/records'
import type { ProjectReference } from '../../api/projects'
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

function open(pdfAssetId = 'AS-1') {
  return mount(WorkPassagesSection, {
    props: { workId: WORK, ownerTabId: 'main', ownerGeneration: 3, pdfAssetId, workTitle: 'Book' },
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
  delete window.prksCopyTextToClipboard
  delete window.prksSetPdfPassageCorrection
  delete window.prksPdfPassageCorrection
  delete window.prksConfirmDestructive
  delete window.prksCapturedWorkPanelStill
  delete window.prksWatchPassageSources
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
    const resolveConflict = vi.fn(async () => {
      state.operations = []
      return null
    })
    window.prksSync!.store!.resolveConflict = resolveConflict
    window.prksConfirmDestructive = vi.fn(async () => true)
    const view = open('')
    await flushPromises()
    const item = view.get('[data-prks-role="work-passage-refused"]')
    expect(item.text()).toContain('words the server refused')
    expect(item.text()).toContain('The file changed before the server recorded this capture')
    expect(view.findAll('[data-prks-role="work-passage"]')).toHaveLength(0)
    await item.get('[data-prks-role="work-passage-refused-discard"]').trigger('click')
    await flushPromises()
    expect(resolveConflict).toHaveBeenCalledWith('op-PS-9', false)
    expect(view.find('[data-prks-role="work-passage-refused"]').exists()).toBe(false)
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
    await view.get('[data-prks-role="work-passage-refused-copy"]').trigger('click')
    await flushPromises()
    expect(copy).toHaveBeenCalledWith(quote)
    expect(view.text()).toContain('Text copied.')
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
    expect(window.prksBeginPdfPassageRegion).toHaveBeenCalledWith('main', 3, WORK, 'AS-1')
    expect(view.text()).toContain('Drag a rectangle on the page in the PDF. Esc cancels.')
    done('saved')
    await flushPromises()
    expect(view.text()).not.toContain('Drag a rectangle')

    await view.get('[data-prks-role="work-passage-region"]').trigger('click')
    done('unavailable')
    await flushPromises()
    expect(view.text()).toContain('The reader does not show this file now.')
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
    expect(view.find('button[aria-label="Go to the page of the Passage “the quoted text”"]').exists()).toBe(false)
  })

  it('shows the page in the pane that owns the Work', async () => {
    world([row()])
    window.prksShowWorkPdfPage = vi.fn(() => true)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Go to the page of the Passage “the quoted text”"]').trigger('click')
    expect(window.prksShowWorkPdfPage).toHaveBeenCalledWith('main', 3, WORK, 'AS-1', 5, expect.any(Object))
    expect(view.find('[role="status"]').exists()).toBe(false)
  })

  it('offers the page only for a Passage of the file the reader shows', async () => {
    world([row(), row({ id: 'PS-2', asset_id: 'AS-2', quote: 'from the other file' })])
    const view = open()
    await flushPromises()
    expect(view.find('button[aria-label="Go to the page of the Passage “the quoted text”"]').exists()).toBe(true)
    expect(view.find('button[aria-label="Go to the page of the Passage “from the other file”"]').exists()).toBe(false)
  })

  it('says so when the reader cannot show the page', async () => {
    world([row()])
    window.prksShowWorkPdfPage = vi.fn(() => false)
    const view = open()
    await flushPromises()
    await view.get('button[aria-label="Go to the page of the Passage “the quoted text”"]').trigger('click')
    expect(view.get('[role="status"]').text()).toBe('The reader does not show this file now.')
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
      'PRKS deletes the Passage “the quoted text” and any link to it in a Research Project. The PDF and its annotations do not change.'
    expect(asked).toEqual([
      'PRKS deletes the Passage “the quoted text” and its links in 2 Research Projects. The PDF and its annotations do not change.',
      unknown,
      unknown,
    ])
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
      message: 'PRKS deletes the Passage “the quoted text”. The PDF and its annotations do not change.',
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
      expect(view.text()).toContain('PRKS could not move the links.')
      expect(view.text()).not.toContain('store text')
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
      expect(to.findAll('option').map((option) => option.text())).toEqual(['Right', 'Better'])
      await to.setValue('PS-3')
      await view.get('[data-prks-role="work-passage-move-choice"] input').setValue(true)
      await view.get('[data-prks-role="work-passage-move-confirm"]').trigger('click')
      await flushPromises()
      expect(vi.mocked(moveLinksToCorrection).mock.calls[0][1]).toBe('PS-3')
    })
  })
})
