import '../../../../frontend/js/research-links.js'
import '../../../../frontend/js/name-order.js'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, nextTick } from 'vue'
import { resetPrksQueryClientForTests } from '../../query/client'
import { NOW, detail, fakeServer } from '../projects/test-support/page'
import { fakeQueue, type QueuedOperation } from '../projects/test-support/queue'
import { hideMessage, message, registerUndo, undoLast } from '../undo/undo'
import { bibliographyRequest } from '../annotated-bibliography/opening'
import { CitationExportError } from '../citations/export'
import BulkSheet from './BulkSheet.vue'
import SelectionBar from './SelectionBar.vue'
import { readOnly } from '../library-role/role'
import { registerWorkSelection, resetSelectionForTests, type SelectionFile, type SelectionView } from './selection'

const cites = vi.hoisted(() => ({ exportCitations: vi.fn(), incompleteCitations: vi.fn(async () => [] as unknown[]) }))
// The sites never answer here: nothing may wait for them.
vi.mock('../../api/player-sites', () => ({ listPlayerSites: () => new Promise(() => {}) }))
vi.mock('../citations/export', async (original) => ({ ...await original<object>(), ...cites }))

enableAutoUnmount(afterEach)

const file = (title: string, video = false, shown = true): SelectionFile => ({ title, meta: '1986', shown, video })
let files: Map<string, SelectionFile>
let view: SelectionView
let submitted: unknown[][]

/** What `work-selection.js` does with the bar and the window. */
async function show(change: Partial<SelectionView>): Promise<void> {
  view = { ...view, ...change }
  window.prksShowWorkSelection?.(view)
  await nextTick()
  await flushPromises()
}

const get = <T extends HTMLElement = HTMLElement>(selector: string): T => {
  const el = document.querySelector<T>(selector)
  if (!el) throw new Error(`no ${selector}`)
  return el
}
const text = (selector: string): string => get(selector).textContent!.replace(/\s+/g, ' ').trim()
const rows = (): string[] => [...document.querySelectorAll('.prks-bulk-choice')].map((el) => el.textContent!.trim())
const applyButton = (): HTMLButtonElement => get<HTMLButtonElement>('[data-bulk-apply]')

async function click(selector: string): Promise<void> {
  get(selector).click()
  await flushPromises()
}

async function type(value: string): Promise<void> {
  const field = get<HTMLInputElement>('[data-bulk-search]')
  field.value = value
  field.dispatchEvent(new Event('input'))
  await nextTick()
}

const PATHS: Record<string, string> = { 'F-1': 'Coast', 'F-2': 'Coast → Marsh', 'F-3': 'West → Marsh hay' }

beforeEach(async () => {
  files = new Map([['W-1', file('Harbours')], ['W-2', file('Tide film', true)], ['W-3', file('Salt', false, false)]])
  view = { active: false, session: 0, ids: [], submitting: false, sheet: null, file: null, error: '' }
  submitted = []
  registerWorkSelection(window)
  // jsdom lays nothing out.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as never)
  vi.stubGlobal('prksWorkSelectionFiles', () => files)
  vi.stubGlobal('prksWorkSelectionOpenSheet', (sheet: SelectionView['sheet']) => show({ sheet, error: '' }))
  vi.stubGlobal('prksWorkSelectionCloseSheet', () => show({ sheet: null, file: null }))
  vi.stubGlobal('prksWorkSelectionExit', () => show({ active: false, ids: [], sheet: null }))
  vi.stubGlobal('prksWorkSelectionSubmitPayload', async (...args: unknown[]) => { submitted.push(args) })
  vi.stubGlobal('fetchFolders', async () => ({
    source: 'server',
    rows: [
      { id: 'F-3', title: 'Marsh hay', parent_id: 'F-9' }, { id: 'F-1', title: 'Coast', parent_id: null },
      { id: 'F-2', title: 'Marsh', parent_id: 'F-1' },
    ],
  }))
  vi.stubGlobal('prksFolderPathLabel', (id: string) => PATHS[id])
  vi.stubGlobal('fetchTags', async () => ({
    source: 'cache',
    rows: [{ id: 'T-2', name: 'Salt', aliases: ['Halite'], color: '#123456' }, { id: 'T-1', name: 'Hay', aliases: [] }],
  }))
  mount({ render: () => [h(SelectionBar), h(BulkSheet)] }, { attachTo: document.body })
  await show({ active: true, ids: ['W-1', 'W-2'] })
})

afterEach(() => {
  resetSelectionForTests()
  readOnly.value = false
  hideMessage()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  cites.exportCitations.mockReset()
  resetPrksQueryClientForTests()
  delete window.prksSync
})

describe('The bar of Select mode', () => {
  it('names All and None in words, and turns off what needs a file', async () => {
    expect(text('[data-bulk-announce]')).toBe('2 selected')
    expect([text('[data-bulk-select-all]'), text('[data-bulk-clear]')]).toEqual(['All', 'None'])
    await show({ ids: [] })
    const off = [...document.querySelectorAll<HTMLButtonElement>('#prks-bulk-toolbar button:disabled')].map((el) => el.dataset.bulkOpen ?? 'none')
    expect(off).toEqual(['review', 'status', 'folder', 'tags', 'cite', 'add', 'none'])
    await show({ active: false })
    expect(get('#prks-bulk-toolbar').classList.contains('hidden')).toBe(true)
    expect(text('[data-bulk-announce]')).toBe('')
  })

  it('has the rest in a menu, without Tags for a Reader', async () => {
    const items = async (): Promise<string[]> => {
      get('[data-bulk-more]').click()
      await flushPromises()
      return [...document.querySelectorAll<HTMLElement>('[data-bulk-more-item]')].map((el) => el.dataset.bulkMoreItem!)
    }
    readOnly.value = true
    expect(await items()).toEqual(['cite', 'all', 'none'])
    readOnly.value = false
    await nextTick()
    expect([...document.querySelectorAll<HTMLElement>('[data-bulk-more-item]')].map((el) => el.dataset.bulkMoreItem)).toEqual(['tags', 'cite', 'all', 'none'])
    await click('[data-bulk-more-item="tags"]')
    await vi.waitFor(() => expect(view.sheet).toBe('tags'))
  })

  it('takes the focus back when the window closes', async () => {
    await click('[data-bulk-open="status"]')
    expect(document.activeElement?.id).toBe('prks-bulk-sheet-title')
    await click('[data-bulk-cancel]')
    expect(document.activeElement).toBe(get('[data-bulk-open="status"]'))
    await click('[data-bulk-open="review"]')
    view = { ...view, ids: [] }
    await click('[data-bulk-cancel]')
    expect(document.activeElement).toBe(get('[data-bulk-select-all]'))
  })
})

describe('The window of Select mode', () => {
  it('sets a status, and keeps the choice when it fails', async () => {
    await show({ sheet: 'status' })
    expect([applyButton().disabled, applyButton().textContent!.trim()]).toEqual([true, 'Set status for 2 files'])
    await click('[data-value="Paused"]')
    expect(text('.prks-bulk-sheet__confirm')).toBe('Set 2 files to Paused?')
    await click('[data-bulk-apply]')
    expect(submitted).toEqual([[{ work_ids: ['W-1', 'W-2'], action: 'set_status', status: 'Paused' }]])
    await show({ submitting: true })
    expect([applyButton().textContent!.trim(), document.activeElement?.id]).toEqual(['Working…', 'prks-bulk-sheet-title'])
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(view.sheet).toBe('status')
    await show({ submitting: false, error: 'No answer.' })
    expect(text('.prks-bulk-sheet__error')).toBe('No answer.')
    expect(document.activeElement).toBe(applyButton())
    expect(get('[data-value="Paused"]').getAttribute('aria-pressed')).toBe('true')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(view.sheet).toBeNull()
  })

  it('finds a folder by its name first, and never moves to one that is out of sight', async () => {
    await show({ sheet: 'folder' })
    expect(rows()).toEqual(['No folder', 'Coast', 'MarshCoast', 'Marsh hay'])
    await type('marsh')
    expect(rows()).toEqual(['MarshCoast', 'Marsh hay'])
    await click('.prks-bulk-choice input')
    expect(text('.prks-bulk-sheet__confirm')).toBe('Move 2 files to Coast → Marsh?')
    await click('[data-bulk-apply]')
    expect(submitted).toEqual([[{ work_ids: ['W-1', 'W-2'], action: 'move_folder', folder_id: 'F-2' }, { folder: 'Coast → Marsh' }]])
    await type('hay')
    expect(applyButton().disabled).toBe(true)
    await type('')
    await click('.prks-bulk-choice input')
    expect(text('.prks-bulk-sheet__confirm')).toBe('Remove 2 files from their folders?')
    await click('[data-bulk-apply]')
    expect(submitted[1]?.[0]).toMatchObject({ folder_id: null })
  })

  it('offers no choice without the folders, and reads them again', async () => {
    const read = window.fetchFolders
    vi.stubGlobal('fetchFolders', async () => { throw new Error('HTTP 500') })
    await show({ sheet: 'folder' })
    expect(rows()).toEqual([])
    expect(text('.prks-bulk-sheet__error')).toContain('Could not load folders')
    expect(applyButton().disabled).toBe(true)
    vi.stubGlobal('fetchFolders', read)
    await click('[data-bulk-retry]')
    expect(rows()[0]).toBe('No folder')
  })

  it('keeps the marked tags while the search changes, and shows them alone', async () => {
    await show({ sheet: 'tags' })
    expect(text('.prks-bulk-sheet__body')).toContain('Using cached tags.')
    expect(rows()).toEqual(['Hay', 'Salt'])
    await click('[value="T-1"]')
    await type('halite')
    expect(rows()).toEqual(['SaltHalite'])
    await click('[data-bulk-review]')
    expect(rows()).toEqual(['Hay'])
    await click('[data-tag-op="remove"]')
    expect(text('.prks-bulk-sheet__confirm')).toBe('Remove 1 tag from 2 files?')
    await click('[data-bulk-apply]')
    expect(submitted[0]?.[0]).toEqual({ work_ids: ['W-1', 'W-2'], action: 'remove_tags', tag_ids: ['T-1'] })
    expect(submitted[0]?.[1]).toMatchObject({ tag: 'Hay' })
    await click('[value="T-1"]')
    expect(rows()).toEqual(['Hay', 'Salt'])
  })

  it('changes the tags of one file and says which were saved', async () => {
    const reached = vi.fn()
    const saveTags = vi.fn(async (_changes: unknown, saved: (tag: object, present: boolean) => void) => { saved({ id: 'T-2' }, true) })
    const one = { id: 'W-1', readTags: async () => new Set(['T-1']), saveTags }
    vi.stubGlobal('prksWorkSelectionSubmitFile', (save: (it: unknown, reached: () => void) => unknown) => save(one, reached))
    await show({ active: false, ids: [], file: one as never, sheet: 'tags' })
    expect(document.querySelector('[data-tag-op]')).toBeNull()
    expect(applyButton().disabled).toBe(true)
    await click('[value="T-1"]')
    await click('[value="T-2"]')
    await click('[data-bulk-apply]')
    expect(saveTags.mock.calls[0]?.[0]).toEqual([
      { tag: { id: 'T-2', name: 'Salt', color: '#123456' }, present: true }, { tag: { id: 'T-1', name: 'Hay', color: undefined }, present: false },
    ])
    expect(reached).toHaveBeenCalledOnce()
    expect(text('.prks-bulk-sheet__confirm')).toBe('Change 1 tag of this file?')
  })

  it('takes files out of the selection only after Keep', async () => {
    const drop = vi.fn()
    vi.stubGlobal('prksWorkSelectionDrop', drop)
    await show({ ids: ['W-1', 'W-3', 'W-9'], sheet: 'review' })
    expect(rows()).toEqual(['Harbours1986', 'Salt1986Outside the current filter', 'W-9No longer shown'])
    await click('[value="W-9"]')
    expect([drop.mock.calls.length, applyButton().textContent!.trim()]).toEqual([0, 'Keep 2 files'])
    await click('[data-bulk-apply]')
    expect(drop).toHaveBeenCalledWith(['W-9'])
    expect(view.sheet).toBeNull()
  })

  it('cites only the files that are still selected', async () => {
    cites.incompleteCitations.mockResolvedValueOnce(['W-1', 'W-2'].map((id) => ({ id, title: id, missing: ['year'] })))
    await show({ sheet: 'cite' })
    await show({ sheet: 'cite', ids: ['W-1'] })
    expect(text('[data-bulk-cite-incomplete]')).toContain('1 of 1 file')
    cites.exportCitations.mockResolvedValueOnce({ cited: 1, missing: 0 })
    await click('[data-bulk-cite="bibtex"]')
    expect(cites.exportCitations).toHaveBeenCalledWith(['W-1'], 'bibtex')
  })

  it('opens the annotated bibliography of the selection in place of the window', async () => {
    const opened = vi.fn()
    vi.stubGlobal('openModal', opened)
    await show({ sheet: 'cite', ids: ['W-2', 'W-1'] })
    await click('[data-bulk-annotated]')
    expect(view.sheet).toBeNull()
    expect(opened).toHaveBeenCalledWith('annotated-bibliography-modal')
    expect(bibliographyRequest.value).toEqual({ parts: [{ workIds: ['W-2', 'W-1'] }] })
  })

  it('cites, names files with missing details, and reports what was copied', async () => {
    cites.incompleteCitations.mockResolvedValueOnce([{ id: 'W-2', title: 'okafor<b>', missing: ['author', 'year'] }])
    await show({ sheet: 'cite' })
    expect(text('[data-bulk-cite-incomplete]')).toBe('1 of 2 files has missing details. You can still cite it.okafor<b>No author · No year')
    expect(get('[data-bulk-cite-incomplete] a').getAttribute('href')).toBe('#/works/W-2')
    expect(document.querySelector('[data-bulk-apply]')).toBeNull()
    cites.exportCitations.mockResolvedValueOnce({ cited: 1, missing: 1 })
    await click('[data-bulk-cite="bib-file"]')
    expect(cites.exportCitations).toHaveBeenCalledWith(['W-1', 'W-2'], 'bib-file')
    expect(text('.prks-bulk-sheet__confirm')).toBe('Downloaded citations for 1 file. 1 selected file no longer exists.')
    cites.exportCitations.mockRejectedValueOnce(new CitationExportError('None of the selected files exist any more.'))
    await click('[data-bulk-cite="formatted"]')
    expect(text('.prks-bulk-sheet__error')).toBe('None of the selected files exist any more.')
    cites.exportCitations.mockRejectedValueOnce(new Error('HTTP 500'))
    await click('[data-bulk-cite="bibtex"]')
    expect(text('.prks-bulk-sheet__error')).toContain('Citations need a connection to PRKS.')
  })
})

describe('Add to…', () => {
  const project = (id: string, title: string, updated: string, state = 'active') => ({
    id, title, purpose: '', state, color: '', symbol: '', revision: 0, question_count: 0, open_question_count: 0, open_problem_count: 0, link_count: 0,
    created_at: NOW, updated_at: updated,
  })
  let queue: ReturnType<typeof fakeQueue>
  let stopUndo: () => void
  let links: object[]

  beforeEach(() => {
    queue = fakeQueue()
    vi.stubGlobal('prksDurableOperationsOrNone', queue.store.listOperations)
    stopUndo = registerUndo(window)
    links = []
    fakeServer({
      'GET /api/projects': () => ({ status: 200, body: [
        project('RP-1', 'Late style', '2026-12-20T10:00:00Z'), project('RP-2', 'Closed', '2026-12-28T10:00:00Z', 'archived'),
      ] }),
      'GET /api/projects/RP-1': () => ({ status: 200, body: { ...detail(0), links } }),
    })
    vi.stubGlobal('fetchPlaylists', async () => [{ id: 'L-1', title: 'Lectures', updated_at: '2026-12-21 10:00:00' }])
  })

  afterEach(() => stopUndo())

  /** The link of `op` as the server has it. */
  const stored = (op: QueuedOperation, change: object = {}) => ({
    id: op.entity_id, question_id: null, role: 'related', locator: '', note: '', revision: 0, created_at: NOW, updated_at: NOW,
    target: { ...(op.payload.target as object), label: 'Harbours', kind: null, project_id: null, project_title: null }, ...change,
  })

  async function open(): Promise<void> {
    get('[data-bulk-open="add"]').click()
    await vi.waitFor(() => get('[data-add-to="search"]'))
  }
  const place = (id: string): HTMLElement => get(`[data-add-to="${id}"]`)

  async function choose(id: string, done: () => void): Promise<void> {
    place(id).click()
    await vi.waitFor(done)
  }

  it('lists what changed last, and says before which files a playlist takes', async () => {
    await open()
    expect([...document.querySelectorAll<HTMLElement>('[data-add-to]')].map((el) => el.dataset.addTo)).toEqual(['L-1', 'RP-1', 'search', 'new'])
    expect(place('L-1').textContent).toContain('Playlist · takes only videos: 1 of 2 files')
    expect(place('RP-1').textContent).toMatch(/Project · changed \S/)
    document.body.click()
    get('[role="menu"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await show({ ids: ['W-1'] })
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull())
    await open()
    expect(place('L-1').textContent).toContain('Playlist · only for videos')
    expect(place('L-1').hasAttribute('data-disabled')).toBe(true)
  })

  it('adds the files to a project once, and tells what was there', async () => {
    await open()
    await choose('RP-1', () => expect(message.text).toBe('2 files added to Late style'))
    expect(message.undoable).toBe(true)
    expect(queue.rows.map(({ operation, payload }) => [operation, (payload.target as { id: string }).id])).toEqual([
      ['CREATE_PROJECT_LINK', 'W-1'], ['CREATE_PROJECT_LINK', 'W-2']])
    expect(view.active).toBe(false)
    await show({ active: true, ids: ['W-1', 'W-3'] })
    await open()
    await choose('RP-1', () => expect(message.text).toBe('1 file added to Late style, 1 was already there'))
    await show({ active: true, ids: ['W-1'] })
    await open()
    await choose('RP-1', () => expect(message.text).toBe('All of these files are already in Late style'))
    expect(queue.rows).toHaveLength(3)
  })

  it('takes the files out again with Undo, before and after the server has them', async () => {
    await open()
    await choose('RP-1', () => expect(message.undoable).toBe(true))
    await undoLast()
    expect(queue.rows).toEqual([])

    await show({ active: true, ids: ['W-1', 'W-2'] })
    await open()
    await choose('RP-1', () => expect(message.undoable).toBe(true))
    links = queue.rows.map((op) => stored(op))
    for (const op of [...queue.rows]) queue.acknowledge(op)
    await undoLast()
    expect(queue.rows.map(({ operation, entity_id, base_revision }) => [operation, entity_id, base_revision])).toEqual(
      links.map((link) => ['DELETE_PROJECT_LINK', (link as { id: string }).id, 0]))
  })

  it('leaves a link that somebody wrote on, and takes the others out', async () => {
    await open()
    await choose('RP-1', () => expect(message.undoable).toBe(true))
    const [first, second] = [...queue.rows] as [QueuedOperation, QueuedOperation]
    links = [stored(first, { note: 'Chapter 2', revision: 1 }), stored(second)]
    queue.acknowledge(first)
    queue.acknowledge(second)
    await undoLast()
    expect(queue.rows.map(({ entity_id }) => entity_id)).toEqual([second.entity_id])
    expect(message.text).toContain('1')
  })

  it('takes out ten files at once', async () => {
    const ids = Array.from({ length: 10 }, (_, at) => `W-${at + 1}`)
    await show({ ids })
    await open()
    await choose('RP-1', () => expect(message.undoable).toBe(true))
    links = queue.rows.map((op) => stored(op))
    for (const op of [...queue.rows]) queue.acknowledge(op)
    await undoLast()
    expect(queue.rows.map(({ operation }) => operation)).toEqual(ids.map(() => 'DELETE_PROJECT_LINK'))
  })

  it('leaves a link whose role was changed here since, also before it is sent', async () => {
    await open()
    await choose('RP-1', () => expect(message.undoable).toBe(true))
    const [first] = queue.rows as [QueuedOperation]
    await queue.store.saveProjectRecord('link', 'RP-1', first.entity_id, { note: 'Chapter 2' }, 0)
    await undoLast()
    expect(queue.rows.map(({ operation, entity_id }) => [operation, entity_id])).toEqual([
      ['CREATE_PROJECT_LINK', first.entity_id], ['SET_PROJECT_LINK_FIELDS', first.entity_id]])
  })

  it('takes nothing out while the server cannot say whether a link is as it was', async () => {
    await open()
    await choose('RP-1', () => expect(message.undoable).toBe(true))
    for (const op of [...queue.rows]) queue.acknowledge(op)
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 503, body: { error: 'down' } }) })
    await undoLast()
    expect(queue.rows).toEqual([])
    expect(message.undoable).toBe(true)
  })

  it('asks the server about a link whose creation got no answer', async () => {
    await open()
    // The row that the test before left can still be undone, so its text is not the sign.
    await choose('RP-1', () => expect(queue.rows).toHaveLength(2))
    await vi.waitFor(() => expect(message.text).toContain('2 files'))
    for (const op of queue.rows) op.attempt_count = 1
    links = []
    await undoLast()
    expect(message.undoable).toBe(true)
    links = queue.rows.map((op) => stored(op, { note: 'Chapter 2', revision: 1 }))
    await undoLast()
    expect(message.undoable).toBe(false)
    expect(queue.rows.map(({ operation }) => operation)).toEqual(['CREATE_PROJECT_LINK', 'CREATE_PROJECT_LINK'])
  })

  it('leaves another selection alone when an earlier one is saved', async () => {
    let saved!: () => void
    vi.stubGlobal('prksMoveWorkToPlaylist', (id: string) => new Promise((resolve) => {
      saved = () => resolve({ kind: 'playlist', id, before: '', after: 'L-1' })
    }))
    await open()
    place('L-1').click()
    await vi.waitFor(() => expect(saved).toBeDefined())
    await show({ session: 9, ids: ['W-3'] })
    saved()
    await vi.waitFor(() => expect(message.text).toBe('1 file added to Lectures'))
    expect(view).toMatchObject({ active: true, ids: ['W-3'] })
  })

  it('adds only the videos to a playlist', async () => {
    const move = vi.fn(async (id: string) => ({ kind: 'playlist' as const, id, before: '', after: 'L-1' }))
    vi.stubGlobal('prksMoveWorkToPlaylist', move)
    await open()
    await choose('L-1', () => expect(message.text).toBe('1 file added to Lectures'))
    expect(move.mock.calls.map(([id]) => id)).toEqual(['W-2'])
  })

  it('keeps what was added when a later video fails', async () => {
    files.set('W-1', file('Harbour film', true))
    vi.stubGlobal('prksMoveWorkToPlaylist', async (id: string) => {
      if (id === 'W-2') throw new Error('Open this video once while connected.')
      return { kind: 'playlist' as const, id, before: '', after: 'L-1' }
    })
    const alert = vi.fn(async () => undefined)
    vi.stubGlobal('prksAlertDialog', alert)
    await open()
    await choose('L-1', () => expect(alert).toHaveBeenCalled())
    expect(message.text).toBe('1 file added to Lectures')
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ message: 'Open this video once while connected.' }))
  })

  it('makes a project with the files and opens it', async () => {
    const navigate = vi.fn()
    vi.stubGlobal('prksNavigate', navigate)
    vi.stubGlobal('prksPromptTextDialog', async () => ' Exile ')
    await open()
    await choose('new', () => expect(message.text).toBe('Project Exile created with 2 files'))
    const made = queue.last('CREATE_PROJECT')
    expect(made.payload.title).toBe('Exile')
    expect(queue.last('CREATE_PROJECT_LINK').payload.project_id).toBe(made.entity_id)
    expect(navigate).toHaveBeenCalledWith(`#/projects/${made.entity_id}`)
  })

  it('leaves out a file that left the selection while the menu or the search was open', async () => {
    await open()
    await show({ ids: ['W-1'] })
    expect(get('[role="menu"]').textContent).toContain('1 file')
    await choose('RP-1', () => expect(message.text).toBe('1 file added to Late style'))
    await show({ active: true, ids: ['W-1', 'W-2', 'W-3'] })
    vi.stubGlobal('prksOpenResearchPicker', (options: { onPick(id: string, type: string): void }) => {
      void show({ ids: ['W-3'] }).then(() => options.onPick('RP-1', 'project'))
    })
    await open()
    await choose('search', () => expect(queue.rows).toHaveLength(2))
    expect(queue.rows.map(({ payload }) => (payload.target as { id: string }).id)).toEqual(['W-1', 'W-3'])
  })

  it('finds every project and playlist by name', async () => {
    let offered: string[] = []
    vi.stubGlobal('prksOpenResearchPicker', (options: { items(): { id: string }[]; onPick(id: string, type: string): void }) => {
      offered = options.items().map(({ id }) => id)
      options.onPick('RP-1', 'project')
    })
    await open()
    await choose('search', () => expect(message.text).toBe('2 files added to Late style'))
    expect(offered).toEqual(['RP-2', 'RP-1', 'L-1'])
  })
})
