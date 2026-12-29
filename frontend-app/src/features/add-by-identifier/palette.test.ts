import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { PrksApiError } from '../../api/http'
import { lookupMetadata } from '../../api/metadata-lookup'
import { readPersons } from '../../api/persons'
import { findAlikeWorks } from '../../api/works-alike'
import { editOnOpen } from './edit-next'
import { createIdentifierRows, type IdentifierRows } from './palette'
import { takeStart } from './start'

vi.mock('../../api/metadata-lookup', { spy: true })
vi.mock('../../api/persons', { spy: true })
vi.mock('../../api/works-alike', { spy: true })
vi.mock('./edit-next', { spy: true })

const DOI = '10.1000/tide'
const FOUND = {
  kind: 'doi', value: DOI, service: { name: 'Crossref', host: 'api.crossref.org' },
  fields: { title: 'Harbour records', author_text: 'Marin, Ana; Kovac, Boris', year: '1998', journal: 'Coast', volume: '83', doc_type: 'article' },
}
const KNOWN = { id: 'W/9', title: 'Harbour records', author: 'Marin', year: '1998', folder: { id: 'F', title: 'Coast' }, match: 'same' }

let rows: IdentifierRows
const close = vi.fn()
const navigate = vi.fn()
const openModal = vi.fn()
const create = vi.fn(async (_fields: unknown, _options: unknown): Promise<unknown> => ({ create: { entity_id: 'W-1' } }))
const shown = () => rows.rows().map(row => [row.id, row.label])

beforeEach(() => {
  vi.useFakeTimers()
  let n = 0
  vi.stubGlobal('prksGenerateEntityId', () => `P-NEW${++n}`)
  vi.mocked(readPersons).mockReset().mockResolvedValue([{ id: 'P-1', first_name: 'Ana', last_name: 'Marín' }])
  vi.stubGlobal('fetchFolders', async () => [{ id: 'F-1', title: 'Philosophy' }])
  vi.stubGlobal('prksCreateWorkDurably', create)
  vi.stubGlobal('prksNavigate', navigate)
  vi.stubGlobal('openModal', openModal)
  vi.stubGlobal('prksFocusedRouteRecord', () => ({ name: 'folder-detail', params: { folderId: 'F-1' } }))
  vi.mocked(findAlikeWorks).mockReset().mockResolvedValue([])
  vi.mocked(lookupMetadata).mockReset().mockResolvedValue(FOUND as never)
  for (const spy of [close, navigate, openModal]) spy.mockClear()
  create.mockClear()
  vi.mocked(editOnOpen).mockClear()
  rows = createIdentifierRows()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Search or jump by DOI or ISBN', () => {
  it('offers the look-up, and asks another service only after that choice', async () => {
    rows.setQuery('tide tables')
    expect(rows.rows()).toEqual([])
    rows.setQuery(`https://doi.org/${DOI}`)
    await vi.runAllTimersAsync()
    expect(rows.rows()).toMatchObject([{ actionId: 'look-up', label: 'Look up this DOI', heading: 'Add by DOI' }])
    expect(rows.rows()[0].subtitle).toContain('Asks Crossref (api.crossref.org) once.')
    expect(lookupMetadata).not.toHaveBeenCalled()
    const asking = rows.run('look-up', close)
    expect(rows.rows()).toMatchObject([{ actionId: 'wait' }])
    await asking
    expect(rows.rows()).toMatchObject([
      { actionId: 'add', label: 'Harbour records', subtitle: 'Ana Marin, Boris Kovac · 1998 · Coast 83', heading: 'Found by DOI',
        note: 'From Crossref. No PDF yet. You can add it later. Goes to Philosophy.' },
      { actionId: 'add-and-edit' },
    ])
    expect(close).not.toHaveBeenCalled()
  })

  it.each([['add', false], ['add-and-edit', true]])('adds the file once with %s', async (action, edits) => {
    rows.setQuery(DOI)
    await rows.run('look-up', close)
    await Promise.all([rows.run(action, close), rows.run(action, close)])
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0]).toMatchObject([
      { title: 'Harbour records', doi: DOI, source: null, folder_id: 'F-1', author_text: '', roles: [{ person_id: 'P-1' }, { person_id: 'P-NEW1' }] },
      { people: [{ id: 'P-NEW1', first_name: 'Boris', last_name: 'Kovac' }] },
    ])
    expect(close).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledExactlyOnceWith('#/works/W-1')
    expect(vi.mocked(editOnOpen).mock.calls).toEqual(edits ? [['W-1']] : [])
  })

  it('keeps all authors as text when one name can be two people', async () => {
    vi.mocked(readPersons).mockResolvedValue([{ id: 'P-1', first_name: 'Ana', last_name: 'Marin' }, { id: 'P-2', first_name: 'Ana', last_name: 'Marin' }])
    rows.setQuery(DOI)
    await rows.run('look-up', close)
    await rows.run('add', close)
    expect(create.mock.calls[0]).toMatchObject([{ author_text: 'Marin, Ana; Kovac, Boris', roles: [] }, { people: [] }])
  })

  it('lets the person try again when the file was not saved', async () => {
    create.mockRejectedValueOnce(new Error('full'))
    rows.setQuery(DOI)
    await rows.run('look-up', close)
    await rows.run('add', close)
    expect(rows.rows()[0]).toMatchObject({ actionId: 'add', note: 'PRKS could not add the file. Try again.' })
    expect(close).not.toHaveBeenCalled()
    await rows.run('add', close)
    expect(navigate).toHaveBeenCalledOnce()
  })

  it('creates nothing when the people could not be read', async () => {
    vi.mocked(readPersons).mockRejectedValue(new TypeError('Failed to fetch'))
    rows.setQuery(DOI)
    await rows.run('look-up', close)
    await rows.run('add', close)
    expect(create).not.toHaveBeenCalled()
    expect(rows.status()).toBe('PRKS could not add the file. Try again.')
  })

  it('opens a file the Library has already, before any look-up', async () => {
    vi.mocked(findAlikeWorks).mockResolvedValue([KNOWN, { ...KNOWN, id: 'W-8', match: 'similar' }] as never)
    const changed = vi.fn()
    rows.subscribe(changed)
    rows.setQuery('0195117891')
    await vi.runAllTimersAsync()
    expect(changed).toHaveBeenCalledOnce()
    expect(findAlikeWorks).toHaveBeenCalledWith({ isbn: '9780195117899' }, expect.anything())
    expect(rows.rows()).toMatchObject([{ kind: 'open', hash: '#/works/W%2F9', heading: 'In your library already', subtitle: 'Marin · 1998 · Coast' }])
    rows.setQuery(DOI)
    await rows.run('look-up', close)
    expect(rows.rows()).toMatchObject([{ kind: 'open' }])
    expect(lookupMetadata).not.toHaveBeenCalled()
  })

  it('tells an unknown DOI from no connection, and offers to add it by hand', async () => {
    rows.setQuery(DOI)
    vi.mocked(lookupMetadata).mockRejectedValue(new PrksApiError('no', 404, 'LOOKUP_NOT_FOUND'))
    await rows.run('look-up', close)
    expect(shown()).toEqual([['identifier-by-hand', 'Add it by hand']])
    expect(rows.rows()[0].subtitle).toContain('Crossref does not know this DOI.')
    vi.mocked(lookupMetadata).mockRejectedValue(new TypeError('offline'))
    await rows.run('look-up', close)
    expect(shown()).toEqual([['identifier-look-up', 'Look up again'], ['identifier-by-hand', 'Add it by hand']])
    expect(rows.status()).toContain('PRKS has no connection')
    await rows.run('by-hand', close)
    expect(openModal).toHaveBeenCalledWith('work-modal')
    expect(takeStart()).toEqual({ kind: 'reference', identifier: DOI })
  })

  it('drops an answer for a text that changed', async () => {
    let answer: (value: never) => void = () => {}
    vi.mocked(lookupMetadata).mockReturnValue(new Promise(resolve => { answer = resolve }))
    rows.setQuery(DOI)
    const asking = rows.run('look-up', close)
    await vi.advanceTimersByTimeAsync(0)
    rows.setQuery('')
    answer(FOUND as never)
    await asking
    expect(rows.rows()).toEqual([])
  })

  it('saves the file but opens no page when Search or jump was closed meanwhile', async () => {
    let saved: (value: unknown) => void = () => {}
    create.mockReturnValueOnce(new Promise(resolve => { saved = resolve }))
    rows.setQuery(DOI)
    await rows.run('look-up', close)
    const adding = rows.run('add-and-edit', close)
    await vi.advanceTimersByTimeAsync(0)
    rows.setQuery('')
    saved({ create: { entity_id: 'W-1' } })
    await adding
    expect(create).toHaveBeenCalledOnce()
    for (const spy of [close, navigate, vi.mocked(editOnOpen)]) expect(spy).not.toHaveBeenCalled()
  })

  it('shows a Reader nothing', () => {
    vi.stubGlobal('prksLibraryReadOnly', () => true)
    rows.setQuery(DOI)
    expect(rows.rows()).toEqual([])
  })
})
