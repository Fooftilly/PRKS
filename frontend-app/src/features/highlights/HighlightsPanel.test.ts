import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectReference } from '../../api/projects'
import type { Highlight, HighlightList, HighlightWork } from './model'

const request = vi.hoisted(() => vi.fn())
const references = vi.hoisted(() => vi.fn())
vi.mock('../../api/http', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/http')>()), prksApiRequest: request }))
vi.mock('../projects/records', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/records')>()),
  readProjectReferences: references,
  effectiveProjectReferences: (rows: ProjectReference[]) => rows,
}))
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import HighlightsPanel from './HighlightsPanel.vue'

const row = (id: string, more: Partial<Highlight> = {}): Highlight => ({
  id, passage_id: '', passage: null, work_id: 'W-2', type: '9', page_index: 0, page_label: '', chapter: null, color: '#ffcd45', meaning: '', comment: '',
  text: `Text ${id}`, text_state: 'read', revision: 0, ...more,
})
const answer = (highlights: Highlight[], total = highlights.length): HighlightList => ({ total, highlights, works: [] })

let lists: Record<string, HighlightList | null>
let reads: string[]
let queue: unknown[]
let tell: (event?: unknown) => void
let mounted: VueWrapper | null = null

function panel(more: object = {}) {
  const wrapper = mount(HighlightsPanel, {
    attachTo: document.body,
    props: {
      record: { type: 'work' as const, id: 'W-1' }, folderId: 'F-1', visible: true, note: '', field: '', plain: false,
      insert: () => '', open: () => undefined, close: () => undefined, ...more,
    },
  })
  mounted = wrapper
  return wrapper
}
const texts = (wrapper: ReturnType<typeof panel>) => wrapper.findAll('.highlight-card__text').map((each) => each.text())

beforeEach(() => {
  vi.useFakeTimers()
  lists = { 'folder:F-1': answer([row('a'), row('b')]), 'work:W-1': answer([]), 'project:PR-1': answer([row('p')]) }
  reads = []
  queue = []
  references.mockResolvedValue([])
  window.prksTextsMatch = (all, query) => all.join('\n').toLowerCase().includes(query.toLowerCase())
  window.prksOfflinePeekEntity = async (_kind, id) => lists[id] ?? null
  window.prksOfflineReadEntity = async (_kind, id) => {
    reads.push(id)
    return { value: lists[id] ?? null, source: lists[id] ? 'server' : 'unavailable' }
  }
  window.prksRefreshPendingPdfAnnotations = async () => queue
  window.prksSync = {
    subscribe: (listener) => { tell = listener; return () => undefined },
  }
})
afterEach(() => {
  mounted?.unmount()
  mounted = null
  prksQueryClient().clear()
  vi.useRealTimers()
  request.mockReset()
})

describe('HighlightsPanel', () => {
  it('starts at the project of the file, else at its folder, else at the file', async () => {
    references.mockResolvedValue([{ project_id: 'PR-1', project_title: 'Mind' }])
    const wrapper = panel()
    await flushPromises()
    expect(texts(wrapper)).toEqual(['Text p'])
    expect(wrapper.findAll('[data-prks-role="highlights-scope"] option').map((each) => each.text()))
      .toEqual(['This file', 'Project: Mind', 'This folder', 'Whole library'])
    references.mockResolvedValue([])
    await wrapper.setProps({ record: { type: 'work', id: 'W-3' } })
    await vi.runOnlyPendingTimersAsync()
    expect(texts(wrapper)).toEqual(['Text a', 'Text b'])
    await wrapper.setProps({ record: { type: 'work', id: 'W-1' }, folderId: '' })
    await flushPromises()
    expect(wrapper.text()).toContain('This file has no highlights yet')
    expect(reads).toEqual(['project:PR-1', 'folder:F-1', 'work:W-1'])
  })

  it('offers a record without a file its projects and the Library, and a project itself', async () => {
    lists['library'] = answer([row('l')])
    const wrapper = panel({ record: { type: 'argument', id: 'A-1' }, folderId: '', field: 'Main text' })
    await flushPromises()
    expect(texts(wrapper)).toEqual(['Text l'])
    expect(wrapper.find('h2').text()).toBe('Highlights for “Main text”')
    await wrapper.setProps({ record: { type: 'project', id: 'PR-1', name: 'Mind' } })
    await flushPromises()
    expect(texts(wrapper)).toEqual(['Text p'])
    expect(wrapper.findAll('[data-prks-role="highlights-scope"] option').map((each) => each.text()))
      .toEqual(['Project: Mind', 'Whole library'])
  })

  it('reads nothing while nobody sees it, and catches up', async () => {
    const wrapper = panel({ visible: false })
    await flushPromises()
    tell({ acknowledged: true, op: { operation: 'CREATE_PDF_ANNOTATION' } })
    await vi.runAllTimersAsync()
    expect(reads).toEqual([])
    await wrapper.setProps({ visible: true })
    await flushPromises()
    expect(reads).toEqual(['folder:F-1'])
  })

  it('searches the stored part without a connection and says so', async () => {
    lists['folder:F-1'] = answer([row('a'), row('b')], 300)
    request.mockRejectedValue(new TypeError('Failed to fetch'))
    const wrapper = panel()
    await flushPromises()
    await wrapper.find('input').setValue('text b')
    await vi.advanceTimersByTimeAsync(300)
    expect(texts(wrapper)).toEqual(['Text b'])
    expect(wrapper.text()).toContain('stores only a part of these highlights')
  })

  it('says that a long stored list is only a part', async () => {
    lists['folder:F-1'] = answer([row('a'), row('b')], 300)
    window.prksOfflineReadEntity = async (_kind, id) => ({ value: lists[id] ?? null, source: 'cache' })
    const wrapper = panel()
    await flushPromises()
    expect(wrapper.text()).toContain('stores only a part of these highlights')
    expect(wrapper.find('[data-prks-role="highlights-more"]').exists()).toBe(false)
  })

  it.each(['offline', 'online'])('searches what this device still sends, %s', async (connection) => {
    const sent = [row('a', { meaning: 'claim' }), row('b', { meaning: 'claim' })]
    lists['folder:F-1'] = answer(sent)
    request.mockImplementation(async (_path, { query }) => {
      if (connection === 'offline') throw new TypeError('Failed to fetch')
      return answer(sent.filter((each) => !query.q && each.meaning === query.meaning))
    })
    window.prksHighlightFields = () => ({ id: 'a', comment: 'fresh', color: '', meaning: 'evidence', place: '' })
    queue = [{ operation: 'SET_PDF_ANNOTATION', entity_id: 'W-2', status: 'pending', payload: { annotation_id: 'a' } }]
    const wrapper = panel()
    await flushPromises()
    const meaning = wrapper.find('[data-prks-role="highlights-meaning"]')
    const found = async (id: string) => {
      await meaning.setValue(id)
      await flushPromises()
      return [wrapper.findAll('.highlight-card').map((each) => each.attributes('data-highlight-id')), wrapper.find('[role="status"]').text()]
    }
    expect(await found('claim')).toEqual([['b'], '1 highlight'])
    expect(await found('evidence')).toEqual([['a'], '1 highlight'])
    await meaning.setValue('')
    await wrapper.find('input').setValue('fresh')
    await vi.advanceTimersByTimeAsync(300)
    expect(wrapper.findAll('.highlight-card')).toHaveLength(1)
  })

  it.each([[1, ['Text a']], [0, []]])('shows the text of a changed highlight only when its place is known (revision %s)', async (revision, shown) => {
    lists['folder:F-1'] = answer([row('a', { revision })])
    const fields = { id: 'a', comment: 'fresh', color: '', meaning: '', place: 'here' }
    window.prksHighlightFields = () => fields
    const peek = window.prksOfflinePeekEntity
    window.prksOfflinePeekEntity = async () => ({ items: [{}], annotations: [{ annotation_id: 'a', revision: 1 }] })
    queue = [{ operation: 'SET_PDF_ANNOTATION', entity_id: 'W-2', status: 'pending', payload: { annotation_id: 'a' } }]
    const wrapper = panel()
    await flushPromises()
    window.prksOfflinePeekEntity = peek
    expect(texts(wrapper).filter((text) => text.startsWith('Text'))).toEqual(shown)
  })

  it('keeps a highlight away that is deleted while the list is read', async () => {
    window.prksHighlightFields = () => null
    const wrapper = panel()
    await flushPromises()
    const later = window.prksOfflineReadEntity!
    let go = () => undefined as void
    window.prksOfflineReadEntity = async (...asked) => {
      await new Promise<void>((resolve) => { go = resolve })
      return later(...asked)
    }
    tell({ acknowledged: true, op: { operation: 'SET_WORK_FOLDER' } })
    await vi.advanceTimersByTimeAsync(300)
    queue = [{ operation: 'DELETE_PDF_ANNOTATION', entity_id: 'W-2', status: 'pending', payload: { annotation_id: 'a' } }]
    tell()
    await flushPromises()
    expect(texts(wrapper)).toEqual(['Text b'])
    go()
    await flushPromises()
    expect(texts(wrapper)).toEqual(['Text b'])
  })

  it('keeps the changes it knows while the browser cannot read the queue', async () => {
    window.prksHighlightFields = () => null
    window.prksRefreshPendingPdfAnnotations = async () => null
    const wrapper = panel()
    await flushPromises()
    expect(texts(wrapper)).toEqual([])
    expect(wrapper.text()).toContain('The highlights could not be loaded.')
    queue = [{ operation: 'DELETE_PDF_ANNOTATION', entity_id: 'W-2', status: 'pending', payload: { annotation_id: 'a' } }]
    window.prksRefreshPendingPdfAnnotations = async () => queue
    await wrapper.findAll('button').find((button) => button.text() === 'Retry')!.trigger('click')
    await flushPromises()
    expect(texts(wrapper)).toEqual(['Text b'])
    window.prksRefreshPendingPdfAnnotations = async () => null
    tell()
    await flushPromises()
    expect(texts(wrapper)).toEqual(['Text b'])
  })

  it('reads again when page labels change', async () => {
    let changed: (workId: string) => void = () => undefined
    window.prksWatchPassageSources = (listener) => { changed = listener; return () => undefined }
    const wrapper = panel()
    await flushPromises()
    lists['folder:F-1'] = answer([row('a', { page_label: 'xii' })])
    changed('W-2')
    await vi.advanceTimersByTimeAsync(300)
    expect(wrapper.text()).toContain('xii')
    delete window.prksWatchPassageSources
  })

  it('reads again when this device hears of a merge of files or people', async () => {
    let merged: () => void = () => undefined
    window.prksOfflineOnMergeLearned = vi.fn((listener: () => void) => { merged = listener })
    const wrapper = panel()
    await flushPromises()
    lists['folder:F-1'] = answer([row('a')])
    merged()
    await vi.advanceTimersByTimeAsync(300)
    expect(texts(wrapper)).toEqual(['Text a'])

    wrapper.unmount()
    mounted = null
    merged()
    await vi.advanceTimersByTimeAsync(300)
    expect(reads).toHaveLength(2)
    delete window.prksOfflineOnMergeLearned
  })

  it.each(['SET_WORK_FOLDER', 'DELETE_PROJECT_LINK', 'DELETE_WORK', 'MERGE_WORKS', 'DELETE_FOLDER', 'DELETE_PASSAGE'])('reads again when %s changes the files of the scope', async (operation) => {
    const wrapper = panel()
    await flushPromises()
    tell({ op: { operation } })
    await vi.advanceTimersByTimeAsync(400)
    expect(reads).toHaveLength(1)
    lists['folder:F-1'] = answer([row('a')])
    tell({ acknowledged: true, op: { operation } })
    await vi.advanceTimersByTimeAsync(400)
    expect(texts(wrapper)).toEqual(['Text a'])
  })

  it('follows the projects of the file when a sent change makes their reads old', async () => {
    const wrapper = panel()
    await flushPromises()
    references.mockResolvedValue([{ project_id: 'PR-1', project_title: 'Mind' }])
    await prksQueryClient().invalidateQueries({ queryKey: prksQueryKeys.projects.all() })
    await flushPromises()
    expect(texts(wrapper)).toEqual(['Text p'])
  })

  it.each([
    [{ operation: 'SET_WORK_METADATA_FIELD', payload: { field: 'year' } }, 2],
    [{ operation: 'SET_WORK_METADATA_FIELD', payload: { field: 'status' } }, 1],
    [{ operation: 'ADD_WORK_PERSON_ROLE' }, 2],
    [{ operation: 'SET_PERSON_METADATA_FIELD', payload: { field: 'last_name' } }, 2],
  ])('reads the source of the quotes again after %j', async (op, times) => {
    panel()
    await flushPromises()
    tell({ acknowledged: true, op })
    await vi.advanceTimersByTimeAsync(400)
    expect(reads).toHaveLength(times)
  })

  it('cites a source as this device changed it', async () => {
    lists['folder:F-1'] = { ...answer([row('a')]), works: [{ id: 'W-2', title: 'Old', author_text: 'Moss', year: '1990', published_date: '', linked_people: [] }] }
    let year: string | null = '2001'
    let known: string | null = null
    window.prksRefreshPendingWorkMetadata = async () => { known = year }
    window.prksEffectiveWorkReferences = (_kind, value) => ({
      ...value, works: (value.works as object[]).map((work) => known ? { ...work, year: known } : work),
    })
    const insert = vi.fn(() => true)
    const wrapper = panel({ insert })
    const cited = async () => {
      await flushPromises()
      insert.mockClear()
      await wrapper.find('[data-prks-role="highlight-insert"]').trigger('click')
      return (insert.mock.calls as unknown as string[][])[0]?.[0]
    }
    expect(await cited()).toContain('Moss 2001')
    // An edit in another pane, not sent yet, and then taken back.
    year = '2002'
    tell(undefined)
    expect(await cited()).toContain('Moss 2002')
    year = null
    tell(undefined)
    expect(await cited()).toContain('Moss 1990')
    expect(reads).toHaveLength(1)
    delete window.prksEffectiveWorkReferences
    delete window.prksRefreshPendingWorkMetadata
  })

  it('cites the people of a source as this device changed them', async () => {
    const person = (id: string, last: string) => ({ person_id: id, role_type: 'Author', credit_name: '', first_name: '', last_name: last })
    lists['folder:F-1'] = { ...answer([row('a')]), works: [{ id: 'W-2', title: 'Old', author_text: '', year: '1990', published_date: '', linked_people: [person('P-1', 'Moss'), person('P-2', 'Reed')] }] }
    let removed = ''
    let renamed = ''
    const known = { removed, renamed }
    window.prksRefreshPendingWorkRoles = async () => { known.removed = removed }
    window.prksRefreshPendingPersonNames = async () => { known.renamed = renamed }
    window.prksEffectiveWorkRolesRows = (rows) => rows.map((work) => ({
      ...work, linked_people: (work as unknown as HighlightWork).linked_people.filter((link) => link.person_id !== known.removed),
    }))
    window.prksApplyPendingPersonNames = (rows) => rows.map((link) => known.renamed ? { ...link, last_name: known.renamed } : link)
    const insert = vi.fn(() => true)
    const wrapper = panel({ insert })
    const cited = async () => {
      await flushPromises()
      insert.mockClear()
      await wrapper.find('[data-prks-role="highlight-insert"]').trigger('click')
      return (insert.mock.calls as unknown as string[][])[0]?.[0]
    }
    expect(await cited()).toMatch(/Moss.*Reed 1990/)
    removed = 'P-2'
    tell(undefined)
    expect(await cited()).toContain('|Moss 1990')
    renamed = 'Mossner'
    tell(undefined)
    expect(await cited()).toContain('|Mossner 1990')
    delete window.prksRefreshPendingWorkRoles
    delete window.prksRefreshPendingPersonNames
    delete window.prksEffectiveWorkRolesRows
    delete window.prksApplyPendingPersonNames
  })

  it('shows nothing of the last file while the next one looks for its projects', async () => {
    const wrapper = panel()
    await flushPromises()
    let late: (read: { value: unknown; source: string }) => void = () => undefined
    window.prksOfflineReadEntity = () => new Promise((resolve) => { late = resolve as typeof late })
    tell({ acknowledged: true, op: { operation: 'SET_PDF_ANNOTATION' } })
    await vi.advanceTimersByTimeAsync(400)
    references.mockReturnValue(new Promise(() => undefined))
    await wrapper.setProps({ record: { type: 'work', id: 'W-3' } })
    await flushPromises()
    expect(texts(wrapper)).toEqual([])
    late({ value: lists['folder:F-1'], source: 'server' })
    await flushPromises()
    expect(texts(wrapper)).toEqual([])
  })

  it('waits for the text of a new highlight', async () => {
    lists['folder:F-1'] = answer([row('a', { text: '', text_state: 'unread' })])
    const wrapper = panel()
    await flushPromises()
    expect(wrapper.text()).toContain('PRKS is reading the marked text')
    expect(wrapper.find('[data-prks-role="highlight-insert"]').exists()).toBe(false)
    lists['folder:F-1'] = answer([row('a')])
    await vi.advanceTimersByTimeAsync(1_500)
    expect(texts(wrapper)).toEqual(['Text a'])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reads).toHaveLength(2)
  })

  it('counts new highlights of the file that wait to be sent', async () => {
    window.prksHighlightFields = () => ({ id: 'n', comment: '', color: '', meaning: '', place: '' })
    const wrapper = panel()
    await flushPromises()
    queue = [{ operation: 'CREATE_PDF_ANNOTATION', entity_id: 'W-1', status: 'pending', payload: { annotation_id: 'n' } }]
    tell()
    await flushPromises()
    expect(wrapper.find('[data-prks-role="highlights-waiting"]').text()).toBe('1 new highlight appears here after it is sent.')
  })

  it('draws a long list in parts and reads the rest from the server', async () => {
    const many = Array.from({ length: 200 }, (_, index) => row(String(index)))
    lists['folder:F-1'] = answer(many, 201)
    request.mockResolvedValue(answer([row('last')], 201))
    const wrapper = panel()
    await flushPromises()
    expect(texts(wrapper)).toHaveLength(50)
    for (let press = 0; press < 4; press += 1) {
      await wrapper.find('[data-prks-role="highlights-more"]').trigger('click')
      await flushPromises()
    }
    expect(texts(wrapper)).toHaveLength(201)
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0]![1].query).toMatchObject({ folder_id: 'F-1', offset: '200' })
    expect(wrapper.find('[data-prks-role="highlights-more"]').exists()).toBe(false)
    expect(document.activeElement?.closest('.highlight-card')?.getAttribute('data-highlight-id')).toBe('last')
  })

  it('marks what the note has, and says when the note takes nothing', async () => {
    const wrapper = panel({ note: 'x [[pdf:b|B]]', insert: () => 'This note cannot be changed now.' })
    await flushPromises()
    expect(wrapper.findAll('[data-used]').map((each) => each.attributes('data-highlight-id'))).toEqual(['b'])
    await wrapper.find('[data-prks-role="highlight-insert"]').trigger('click')
    expect(wrapper.find('.highlight-card').text()).toContain('This note cannot be changed now.')
  })
})
