import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import '../../../../frontend/js/research-links.js'
import CreateFormsHost from './CreateFormsHost.vue'
import { beginOpening, dialogsClosed, dismissDialogInnerLayer, hideDialogs, isDialogDirty, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import { saveNewFile } from './new-file/save'
import { dropUntouchedItem, getProcessingItem, uploadProcessingItem, type ProcessingItemPdf } from '../../api/processing-items'
import { processingItemRow } from '../../api/processing-items.fixtures'
import { PrksApiError } from '../../api/http'
import { VueQueryPlugin } from '@tanstack/vue-query'
import { createPrksQueryClient } from '../../query/client'
import { readCopyPlaces } from '../../api/copy-places'
import { openCamera, readIsbn, ScanError } from '../scan/reader'
import { receiveForProcessing } from '../add-source/to-processing'
import { startNewFileOnPaper, startNewFileWith, startNewFileWithFiles } from '../add-by-identifier/start'
import { lookupMetadata } from '../../api/metadata-lookup'
import { addLibraryPages } from '../../api/pictures'
import { findAlikeWorks } from '../../api/works-alike'
import { alikeOfAdded } from '../alike/added'
import { largeUploads } from '../add-source/large-uploads'

vi.mock('./new-file/save', { spy: true })
vi.mock('../../api/processing-items', { spy: true })
vi.mock('../../api/metadata-lookup', { spy: true })
vi.mock('../../api/works-alike', { spy: true })
vi.mock('../../api/pictures', { spy: true })
vi.mock('../../api/copy-places', { spy: true })
vi.mock('../scan/reader', { spy: true })

const byId = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T

function open(): void {
  showDialog('work-modal')
  beginOpening('work-modal')
}

let unmount: () => void

beforeEach(() => {
  vi.mocked(uploadProcessingItem).mockReset().mockRejectedValue(new TypeError('offline'))
  vi.mocked(getProcessingItem).mockReset()
  vi.mocked(dropUntouchedItem).mockReset().mockResolvedValue(undefined)
  vi.mocked(findAlikeWorks).mockReset().mockResolvedValue([])
  vi.stubGlobal('fetchPersons', async () => [])
  vi.stubGlobal('fetchFolders', async () => [{ id: 'coast', title: 'Coast' }])
  const wrapper = mount(CreateFormsHost, {
    attachTo: document.body, global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  unmount = () => wrapper.unmount()
})

afterEach(() => {
  unmount()
  document.body.innerHTML = ''
  resetDialogsForTest()
  vi.useRealTimers()
  vi.mocked(saveNewFile).mockClear()
  vi.unstubAllGlobals()
})

/** Enter an address, a DOI or an ISBN as the source. */
async function enter(source: string): Promise<void> {
  byId('work-source-address').value = source
  byId('work-source-address').dispatchEvent(new Event('input', { bubbles: true }))
  document.querySelector<HTMLElement>('[data-look-up-source]')!.click()
  await flushPromises()
}

const press = async (selector: string) => {
  document.querySelector<HTMLElement>(selector)!.click()
  await flushPromises()
}

describe('New File form', () => {
  it('creates a video only after the browser told if it plays it', async () => {
    URL.createObjectURL = () => 'blob:x'
    URL.revokeObjectURL = () => {}
    let film: HTMLVideoElement | null = null
    const src = vi.spyOn(HTMLMediaElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLMediaElement) { film = this as HTMLVideoElement })
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    startNewFileWithFiles([new File([Uint8Array.of(0, 0, 0, 24), 'ftypisom', new Uint8Array(12)], 'walk.mp4', { type: 'video/mp4' })], '')
    open()
    await vi.waitFor(() => expect(film).not.toBeNull())
    await flushPromises()
    const create = byId<HTMLButtonElement>('save-work-btn')
    expect([create.disabled, Boolean(document.querySelector('[data-prks-film-tries]'))]).toEqual([true, true])
    expect(uploadProcessingItem).not.toHaveBeenCalled()
    film!.dispatchEvent(new Event('error'))
    await flushPromises()
    expect([create.disabled, Boolean(document.querySelector('[data-prks-film-tries]'))]).toEqual([false, false])
    expect(document.querySelector('[data-prks-film-problem]')?.textContent).toContain('cannot play this video')
    expect(uploadProcessingItem).toHaveBeenCalledOnce()
    src.mockRestore()
    load.mockRestore()
  })

  it('sends no video when the form was closed while the browser tried it', async () => {
    URL.createObjectURL = () => 'blob:x'
    URL.revokeObjectURL = () => {}
    let film: HTMLVideoElement | null = null
    const src = vi.spyOn(HTMLMediaElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLMediaElement) { film = this as HTMLVideoElement })
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    startNewFileWithFiles([new File([Uint8Array.of(0, 0, 0, 24), 'ftypisom', new Uint8Array(12)], 'walk.mp4', { type: 'video/mp4' })], '')
    open()
    await vi.waitFor(() => expect(film).not.toBeNull())
    hideDialogs()
    dialogsClosed()
    film!.dispatchEvent(new Event('error'))
    await flushPromises()
    expect(uploadProcessingItem).not.toHaveBeenCalled()
    src.mockRestore()
    load.mockRestore()
  })

  it('ends the check of a video after a dropped file that PRKS refuses', async () => {
    URL.createObjectURL = () => 'blob:x'
    URL.revokeObjectURL = () => {}
    let film: HTMLVideoElement | null = null
    const src = vi.spyOn(HTMLMediaElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLMediaElement) { film = this as HTMLVideoElement })
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    startNewFileWithFiles([new File([Uint8Array.of(0, 0, 0, 24), 'ftypisom', new Uint8Array(12)], 'walk.mp4', { type: 'video/mp4' })], '')
    open()
    await vi.waitFor(() => expect(film).not.toBeNull())
    const said = vi.fn()
    vi.stubGlobal('prksAlertMessage', said)
    const refused = new File(['RIFF', new Uint8Array(4), 'AVI LIST'], 'old.avi', { type: 'video/x-msvideo' })
    byId('upload-selected-file').dispatchEvent(Object.assign(new Event('drop', { bubbles: true, cancelable: true }), { dataTransfer: { files: [refused] } }))
    await vi.waitFor(() => expect(said).toHaveBeenCalledOnce())
    film!.dispatchEvent(new Event('error'))
    await flushPromises()
    expect(byId('upload-selected-file').textContent).toContain('walk.mp4')
    expect([byId<HTMLButtonElement>('save-work-btn').disabled, Boolean(document.querySelector('[data-prks-film-tries]'))]).toEqual([false, false])
    expect(uploadProcessingItem).toHaveBeenCalledOnce()
    src.mockRestore()
    load.mockRestore()
  })

  it.each([
    ['work-date', 'work-date-error'],
    ['work-video-published-date', 'work-video-published-date-error'],
  ])('marks only %s invalid when it is left unreadable', async (id, error) => {
    open()
    await flushPromises()
    const input = byId(id)
    input.value = '31/31/2020'
    input.dispatchEvent(new Event('blur'))
    await nextTick()
    expect(Array.from(document.querySelectorAll('#work-modal [aria-invalid="true"]'), el => el.id)).toEqual([id])
    expect(input.getAttribute('aria-describedby')).toBe(error)
    expect(byId(error).textContent).toContain('dd/mm/yyyy')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(input.hasAttribute('aria-invalid')).toBe(false)
  })

  it('asks for a source first, and sends nothing without one', async () => {
    open()
    await flushPromises()
    expect(byId('work-title').closest<HTMLElement>('section')!.style.display).toBe('none')
    expect(byId('save-work-btn').style.display).toBe('none')
    byId('work-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flushPromises()
    expect(byId('work-file-error').textContent).toBe('Choose a file, or enter an address, a DOI or an ISBN.')
    expect(document.activeElement?.id).toBe('upload-drop-zone')
    expect(document.querySelector('#work-modal .modal-body--scroll')?.hasAttribute('inert')).toBe(false)
  })

  it('opens the closed section that holds the first error', async () => {
    open()
    await flushPromises()
    byId('work-title').value = 'Dated'
    const file = new File(['%PDF-1.4'], 'dated.pdf', { type: 'application/pdf' })
    Object.defineProperty(byId('work-file'), 'files', { value: [file], configurable: true })
    byId('work-file').dispatchEvent(new Event('change'))
    await vi.waitFor(() => expect(byId('upload-selected-file-name').textContent).toBe('dated.pdf'))
    byId('work-date').value = '31/31/2020'
    const section = byId<HTMLDetailsElement>('work-upload-biblio-details')
    const body = section.querySelector('.work-upload-meta__details-body')
    expect([section.open, body?.hasAttribute('inert')]).toEqual([false, true])
    byId('save-work-btn').click()
    await flushPromises()
    expect([section.open, body?.hasAttribute('inert')]).toEqual([true, false])
    expect(document.activeElement?.id).toBe('work-date')
  })

  it('keeps a choice without a file when a slow file is read after it', async () => {
    open()
    await flushPromises()
    const file = new File(['%PDF-1.4'], 'slow.pdf', { type: 'application/pdf' })
    let read = (_head: ArrayBuffer): void => {}
    vi.spyOn(file, 'slice').mockReturnValue({
      arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { read = resolve }),
    } as unknown as Blob)
    Object.defineProperty(byId('work-file'), 'files', { value: [file], configurable: true })
    byId('work-file').dispatchEvent(new Event('change'))
    await press('[data-new-entry]')
    read(new TextEncoder().encode('%PDF-1.4').buffer)
    await flushPromises()
    expect(byId<HTMLInputElement>('work-source-kind').value).toBe('reference')
  })

  it('closes an open list before the dialog', async () => {
    open()
    await flushPromises()
    await press('[data-new-entry]')
    byId('work-folder-search').focus()
    await nextTick()
    expect(byId('folder-results').classList).toContain('is-open')
    expect(dismissDialogInnerLayer('work-modal')).toBe(true)
    await nextTick()
    expect(byId('folder-results').classList).not.toContain('is-open')
    expect(dismissDialogInnerLayer('work-modal')).toBe(false)
  })

  it('drops the lists an earlier opening loaded late', async () => {
    const answers: Array<(rows: unknown[]) => void> = []
    vi.stubGlobal('fetchFolders', () => new Promise(resolve => { answers.push(resolve) }))
    open()
    hideDialogs()
    open()
    answers[1]([{ id: 'coast', title: 'Coast' }])
    await flushPromises()
    answers[0]([{ id: 'old', title: 'Old' }])
    await flushPromises()
    await press('[data-new-entry]')
    byId('work-folder-search').focus()
    await nextTick()
    const rows = Array.from(document.querySelectorAll('#folder-results .result-item strong'), el => el.textContent)
    expect(rows).toEqual(['Uncategorized', 'Coast'])
  })

  it('creates a video with its picked tag and opens the Work', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-17T23:59:00Z') })
    const create = vi.fn(async (_fields: unknown, _options: unknown) => ({ create: { entity_id: 'W/1' } }))
    const navigate = vi.fn()
    vi.stubGlobal('prksCreateWorkDurably', create)
    vi.stubGlobal('prksNavigate', navigate)
    vi.stubGlobal('prksTagMatchesQuery', () => true)
    vi.stubGlobal('fetchTags', async () => [{ id: 'T-1', name: 'Marsh' }])
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ title: 'Lecture', author: '', seconds: null, picture_url: '', picture: null })))
    open()
    await flushPromises()
    await enter('https://youtu.be/id')
    byId('upload-tag-search').focus()
    await flushPromises()
    document.querySelector('#upload-tag-results .result-item')
      ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    byId('save-work-btn').click()
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('#/works/W%2F1'))
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).toMatchObject({
      title: 'Lecture',
      urldate: '2026-11-17',
    })
    expect(create.mock.calls[0][1]).toEqual({ tags: [{ id: 'T-1', name: 'Marsh' }], people: [] })
  })

  it('saves the file only after its new tag and playlist exist, and with both', async () => {
    let finishTag!: (created: { entity_id: string }) => void
    let finishPlaylist!: (id: string) => void
    const create = vi.fn(async (_fields: unknown, _options: unknown) => ({ create: { entity_id: 'W-1' } }))
    vi.stubGlobal('prksCreateWorkDurably', create)
    vi.stubGlobal('prksNavigate', vi.fn())
    vi.stubGlobal('prksTagMatchesQuery', () => false)
    vi.stubGlobal('fetchTags', async () => [])
    vi.stubGlobal('fetchPlaylists', async () => [])
    vi.stubGlobal('prksCreateTagDurably', () => new Promise(resolve => { finishTag = resolve }))
    vi.stubGlobal('createPlaylist', () => new Promise(resolve => { finishPlaylist = resolve }))
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ title: 'Lecture', author: '', seconds: null, picture_url: '', picture: null })))
    open()
    await flushPromises()
    await enter('https://youtu.be/id')
    for (const [id, name] of [['upload-tag-search', 'Fen'], ['work-video-playlist-search', 'Coast']]) {
      const input = byId(id)
      input.focus()
      input.value = name
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flushPromises()
      document.querySelector('#work-modal .result-item--create')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      await flushPromises()
    }
    byId('save-work-btn').click()
    await flushPromises()
    finishPlaylist('P-1')
    await flushPromises()
    expect(create).not.toHaveBeenCalled()
    finishTag({ entity_id: 'T-1' })
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(create.mock.calls[0]).toMatchObject([
      { playlist_id: 'P-1' },
      { tags: [{ id: 'T-1', name: 'Fen' }] },
    ])
  })

  it('stales the cached pages that show a new file, and never Recent', async () => {
    const called: string[] = []
    for (const name of [
      'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged', 'prksMarkWorksBrowseChanged',
      'prksMarkRecentlyAddedChanged', 'prksMarkFoldersDomainChanged', 'prksMarkRecentChanged',
    ]) vi.stubGlobal(name, () => called.push(name))
    open()
    await flushPromises()
    byId('save-work-btn').click()
    await vi.waitFor(() => expect(saveNewFile).toHaveBeenCalledOnce())
    const { markCreated } = vi.mocked(saveNewFile).mock.calls[0]![0]

    const cards = ['prksMarkFoldersDomainChanged', 'prksMarkRecentlyAddedChanged', 'prksMarkWorksBrowseChanged']
    markCreated({ people: false })
    expect(called.splice(0).sort()).toEqual(cards)
    markCreated({ people: true })
    expect(called.sort()).toEqual([...cards, 'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged'].sort())
  })

  it('stales them again when the pages of a library came', async () => {
    const changed = vi.fn()
    vi.stubGlobal('prksMarkWorkBrowseDisplayChanged', changed)
    open()
    await flushPromises()
    byId('save-work-btn').click()
    await vi.waitFor(() => expect(saveNewFile).toHaveBeenCalledOnce())
    const { addLibraryPages: add } = vi.mocked(saveNewFile).mock.calls[0]![0]
    vi.mocked(addLibraryPages).mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce()
    expect([await add('W-1', 'https://library.example/m'), changed.mock.calls.length]).toEqual([false, 0])
    expect([await add('W-1', 'https://library.example/m'), changed.mock.calls.length]).toEqual([true, 1])
  })
})

describe('New File reads the chosen PDF', () => {
  const PDF: ProcessingItemPdf = {
    state: 'read', page_count: 9, title: 'Harbour records', author_text: 'Ana Marin; Boris Kovac; Jo Smith', year: '1998',
    doi: '10.1000/tide', isbn: '', publisher: '', first_line: '', has_text: true,
  }

  function pick(name = 'scan_01.pdf', content = '%PDF-1.4') {
    const file = new File([content], name)
    Object.defineProperty(byId('work-file'), 'files', { value: [file], configurable: true })
    byId('work-file').dispatchEvent(new Event('change'))
    return vi.waitFor(() => expect(byId('upload-selected-file-name').textContent).toBe(name))
  }

  function type(id: string, value: string) {
    byId(id).value = value
    byId(id).dispatchEvent(new Event('input', { bubbles: true }))
  }

  /** The server has the PDF at once and reads it when asked the second time. */
  function serve(pdf: ProcessingItemPdf | null = PDF) {
    vi.mocked(uploadProcessingItem).mockResolvedValue({
      item: processingItemRow({ id: 'I' }), created: true, duplicates: { items: [], works: [], more_items: false, more_works: false },
    })
    vi.mocked(getProcessingItem).mockResolvedValueOnce(processingItemRow({ id: 'I' })).mockResolvedValue(processingItemRow({ id: 'I', pdf }))
  }

  const people = () => Array.from(document.querySelectorAll('#upload-roles-list li'), row => [
    row.querySelector('.prks-upload-person-row__profile')?.textContent, !!row.querySelector('.prks-badge'),
  ])
  const hints = () => Array.from(document.querySelectorAll('[data-from-pdf]'), el => el.getAttribute('data-from-pdf'))

  beforeEach(() => {
    let n = 0
    vi.stubGlobal('prksGenerateEntityId', () => `P-NEW${++n}`)
    vi.stubGlobal('fetchPersons', async () => [
      { id: 'P-1', first_name: 'Ana', last_name: 'Marín' },
      { id: 'P-2', first_name: 'Jo', last_name: 'Smith' }, { id: 'P-3', first_name: 'J.', last_name: 'Smith', aliases: 'Jo Smith' },
    ])
  })

  it('fills the empty fields, links the people it knows and says that the values need a look', async () => {
    serve()
    open()
    await flushPromises()
    await pick()
    expect(byId('work-title').value).toBe('scan 01')
    await vi.waitFor(() => expect(byId('work-title').value).toBe('Harbour records'), { timeout: 3000 })
    expect([byId('work-year').value, byId('work-doi').value]).toEqual(['1998', '10.1000/tide'])
    await nextTick()
    expect(people()).toEqual([['Ana Marín', false], ['Boris Kovac', true]])
    expect(byId('upload-people-error').textContent).toBe('More than one person has this name: Jo Smith. Choose the right one.')
    expect(hints()).toEqual(['title', 'doi', 'year', 'people'])
    type('work-title', 'Mine')
    await nextTick()
    expect(hints()).toEqual(['doi', 'year', 'people'])
  })

  it('reads the ISBN and the publisher of an e-book, and takes them back with it', async () => {
    serve({ ...PDF, isbn: '9780306406157', publisher: 'Harbour Press' })
    open()
    await flushPromises()
    await pick('letters.epub', 'PK\x03\x04..mimetypeapplication/epub+zip')
    const values = () => ['work-title', 'work-isbn', 'work-publisher'].map((id) => byId(id).value)
    await vi.waitFor(() => expect(values()).toEqual(['Harbour records', '9780306406157', 'Harbour Press']), { timeout: 3000 })
    await nextTick()
    expect(document.querySelector('[data-from-pdf="title"]')?.textContent).toBe('Taken from the e-book. Check it.')
    type('work-publisher', 'Mine')
    byId('upload-pdf-change-btn').click()
    await flushPromises()
    expect(values()).toEqual(['', '', 'Mine'])
  })

  it('never replaces what somebody typed', async () => {
    serve()
    open()
    await flushPromises()
    await pick()
    type('work-title', 'Mine')
    type('work-year', '2001')
    type('upload-person-search', 'Bo')
    await vi.waitFor(() => expect(byId('work-doi').value).toBe('10.1000/tide'), { timeout: 3000 })
    await nextTick()
    expect([byId('work-title').value, byId('work-year').value, people()]).toEqual(['Mine', '2001', []])
    expect(hints()).toEqual(['doi'])
  })

  it('leaves a field empty that somebody emptied while the PDF was read', async () => {
    serve()
    open()
    await flushPromises()
    await pick()
    for (const id of ['work-title', 'work-year']) {
      type(id, 'x')
      type(id, '')
    }
    await vi.waitFor(() => expect(byId('work-doi').value).toBe('10.1000/tide'), { timeout: 3000 })
    expect([byId('work-title').value, byId('work-year').value]).toEqual(['', ''])
  })

  it('says why a protected PDF gives nothing, until another file is chosen', async () => {
    serve({ ...PDF, state: 'protected', title: '', author_text: '', year: '', doi: '' })
    open()
    await flushPromises()
    await pick()
    const said = () => document.querySelector('.prks-create-section--source > [role="status"]')?.textContent?.trim()
    await vi.waitFor(() => expect(said()).toBe('This PDF asks for a password, so PRKS cannot read its title. You can still create the file.'), { timeout: 3000 })
    byId('upload-pdf-change-btn').click()
    await nextTick()
    expect(said()).toBeUndefined()
  })

  it('says that the server has no room for this file, and not for the next one', async () => {
    vi.mocked(uploadProcessingItem).mockRejectedValue(new PrksApiError('STORAGE_FULL', 507, 'STORAGE_FULL', { message: 'The disk is full.', item: null }))
    open()
    await flushPromises()
    await pick()
    await vi.waitFor(() => expect(document.querySelector('[data-new-file-no-room]')?.textContent).toContain('The disk is full.'), { timeout: 3000 })
    hideDialogs()
    dialogsClosed()
    open()
    await flushPromises()
    expect(document.querySelector('[data-new-file-no-room]')).toBeNull()
  })

  it('still fills the fields after Create was refused', async () => {
    serve()
    open()
    await flushPromises()
    await pick()
    byId('work-folder-search').value = 'No such folder'
    byId('work-folder-search').dispatchEvent(new Event('input', { bubbles: true }))
    byId('save-work-btn').click()
    await flushPromises()
    expect(byId('work-year').value).toBe('')
    await vi.waitFor(() => expect(byId('work-year').value).toBe('1998'), { timeout: 3000 })
  })

  it('takes everything back with the PDF: the fields, and the upload', async () => {
    serve()
    open()
    await flushPromises()
    await pick()
    await vi.waitFor(() => expect(byId('work-year').value).toBe('1998'), { timeout: 3000 })
    type('work-year', '2002')
    byId('upload-pdf-change-btn').click()
    await flushPromises()
    expect([byId('work-title').value, byId('work-year').value, byId('work-doi').value, people()]).toEqual(['', '2002', '', []])
    expect(dropUntouchedItem).toHaveBeenCalledExactlyOnceWith('I')
  })

  it('takes the upload back when the dialog closes without Create, and stops asking', async () => {
    serve(null)
    open()
    await flushPromises()
    await pick()
    await vi.waitFor(() => expect(getProcessingItem).toHaveBeenCalled(), { timeout: 3000 })
    hideDialogs()
    dialogsClosed()
    await flushPromises()
    const asked = vi.mocked(getProcessingItem).mock.calls.length
    expect(dropUntouchedItem).toHaveBeenCalledExactlyOnceWith('I')
    await new Promise(resolve => { setTimeout(resolve, 1200) })
    expect(getProcessingItem).toHaveBeenCalledTimes(asked)
  })

  it('names the file the library has already, and lets Create go on', async () => {
    const known = { id: 'W-1', title: 'Harbour records', author: 'Ana Marín', year: '1998', folder: null }
    const asked = vi.mocked(findAlikeWorks).mockImplementation(async probe => probe.processing_item_id
      ? [{ ...known, match: 'file' as const }, ...(probe.title ? [{ ...known, id: 'W-2', match: 'similar' as const }] : [])] : [])
    serve()
    open()
    await flushPromises()
    await pick()
    await vi.waitFor(() => expect(document.querySelectorAll('#work-modal [data-alike-match]')).toHaveLength(2), { timeout: 3000 })
    expect(asked.mock.calls.at(-1)![0]).toMatchObject({ processing_item_id: 'I', title: 'scan 01' })
    const source = document.querySelector('.prks-create-section--source')!
    expect(source.querySelector('[data-alike-match]')?.getAttribute('data-alike-match')).toBe('file')
    expect(byId('work-title').closest('.prks-field')?.querySelector('[data-alike-match]')?.getAttribute('data-alike-match')).toBe('similar')
    vi.mocked(saveNewFile).mockImplementationOnce(async (deps) => { deps.closeAndOpen('W-NEW') })
    byId('save-work-btn').click()
    await flushPromises()
    expect(alikeOfAdded('W-NEW').map(work => work.id)).toEqual(['W-1', 'W-2'])
    hideDialogs()
    dialogsClosed()
    await flushPromises()

    open()
    await flushPromises()
    type('work-title', 'Something else')
    type('work-year', '2001')
    await vi.waitFor(() => expect(asked.mock.calls.at(-1)![0]).toMatchObject({ title: 'Something else', year: '2001' }), { timeout: 3000 })
    expect(asked.mock.calls.at(-1)![0]).not.toHaveProperty('processing_item_id')
    hideDialogs()
    dialogsClosed()
    await flushPromises()
  })

  it('looks the DOI up only when asked, and copies what was chosen', async () => {
    serve()
    vi.mocked(lookupMetadata).mockResolvedValue({
      kind: 'doi', value: '10.1000/tide', service: { name: 'Crossref', host: 'api.crossref.org' },
      fields: { title: 'Harbour records, vol. 2', author_text: 'Reed, Tom', year: '1998', journal: 'Coast', doc_type: 'article' },
    } as never)
    open()
    await flushPromises()
    await pick()
    await vi.waitFor(() => expect(hints()).toContain('doi'), { timeout: 3000 })
    expect(lookupMetadata).not.toHaveBeenCalled()
    document.querySelector<HTMLElement>('#work-modal [data-metadata-lookup-run="doi"]')!.click()
    await flushPromises()
    const row = (field: string) => document.querySelector<HTMLInputElement>(`[data-metadata-lookup-field="${field}"] input`)
    expect([row('journal')?.checked, row('title')?.checked, row('author_text')?.checked]).toEqual([true, false, false])
    row('author_text')!.click()
    await nextTick()
    document.querySelector<HTMLElement>('#work-modal [data-metadata-lookup-apply]')!.click()
    await flushPromises()
    expect([byId('work-title').value, byId('work-journal').value, people()]).toEqual(['Harbour records', 'Coast', [['Tom Reed', true]]])
  })
})


describe('New File by DOI or ISBN', () => {
  const FOUND = {
    kind: 'doi', value: '10.1000/tide', service: { name: 'Crossref', host: 'api.crossref.org' },
    fields: {
      title: 'Harbour records', author_text: 'Marin, Ana; Kovac, Boris', year: '1998', journal: 'Coast', volume: '83', issue: '4',
      pages: '435', doc_type: 'inproceedings', doi: '10.1000/tide',
    },
  }
  const field = (id: string, value: string) => {
    byId(id).value = value
    byId(id).dispatchEvent(new Event('input', { bubbles: true }))
  }
  const lookUp = async () => {
    await nextTick()
    document.querySelector<HTMLElement>('[data-identifier-look-up]')!.click()
    await flushPromises()
  }
  const card = () => document.querySelector('[data-identifier-found]')?.textContent
  const failure = () => document.querySelector('[data-identifier-failure]')?.textContent
  const authors = () => Array.from(document.querySelectorAll('#upload-roles-list .prks-upload-person-row__profile'), el => el.textContent)

  beforeEach(async () => {
    let n = 0
    vi.stubGlobal('prksGenerateEntityId', () => `P-NEW${++n}`)
    vi.stubGlobal('fetchPersons', async () => [{ id: 'P-1', first_name: 'Ana', last_name: 'Marín' }])
    vi.mocked(lookupMetadata).mockReset().mockResolvedValue(FOUND as never)
    open()
    await flushPromises()
    await press('[data-new-entry]')
  })

  afterEach(async () => {
    hideDialogs()
    dialogsClosed()
    await flushPromises()
  })

  it('asks only when told, fills the form and creates the file without a PDF', async () => {
    const create = vi.fn(async (_fields: unknown, _options: unknown) => ({ create: { entity_id: 'W-1' } }))
    vi.stubGlobal('prksCreateWorkDurably', create)
    vi.stubGlobal('prksNavigate', vi.fn())
    field('work-identifier', 'https://doi.org/10.1000/tide')
    field('work-journal', 'Mine')
    await flushPromises()
    expect(lookupMetadata).not.toHaveBeenCalled()
    await lookUp()
    expect(lookupMetadata).toHaveBeenCalledExactlyOnceWith('doi', '10.1000/tide', expect.anything())
    expect(card()).toContain('Ana Marin, Boris Kovac · 1998 · Coast 83 (4), 435')
    byId('save-work-btn').click()
    await flushPromises()
    expect(create.mock.calls[0][0]).toMatchObject({
      title: 'Harbour records', year: '1998', journal: 'Mine', volume: '83', doi: '10.1000/tide', doc_type: 'inproceedings', source: null,
      roles: [{ person_id: 'P-1' }, { person_id: 'P-NEW1' }],
    })
    expect(create.mock.calls[0][1]).toMatchObject({ people: [{ id: 'P-NEW1', first_name: 'Boris', last_name: 'Kovac' }] })
  })

  it('takes the answer back when another number is typed, and keeps what somebody typed', async () => {
    field('work-identifier', '10.1000/tide')
    await lookUp()
    field('work-title', 'My title')
    field('work-identifier', '0195117891')
    await nextTick()
    expect([card(), byId('work-title').value, byId('work-year').value, byId('work-doi').value, byId('work-isbn').value, authors()])
      .toEqual([undefined, 'My title', '', '', '9780195117899', []])
  })

  it('looks up again without losing the authors beside one that was changed', async () => {
    field('work-identifier', '10.1000/tide')
    await lookUp()
    expect(authors()).toHaveLength(2)
    const before = authors()
    const role = document.querySelector<HTMLSelectElement>('[data-upload-role-select="1"]')!
    role.value = 'Editor'
    role.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    await lookUp()
    expect(authors()).toEqual(before)
    expect(Array.from(document.querySelectorAll<HTMLSelectElement>('[data-upload-role-select]'), el => el.value)).toEqual(['Author', 'Editor'])
  })

  it('starts the next file without the type that a look-up found', async () => {
    field('work-identifier', '10.1000/tide')
    await lookUp()
    expect(byId('work-doc-type').value).toBe('inproceedings')
    hideDialogs()
    dialogsClosed()
    await flushPromises()
    open()
    await flushPromises()
    expect(byId('work-doc-type').value).toBe('article')
  })

  it('keeps a document type and an ISBN that somebody chose', async () => {
    field('work-isbn', '9780306406157')
    field('work-identifier', '10.1000/tide')
    await lookUp()
    expect([byId('work-isbn').value, byId('work-doc-type').value]).toEqual(['9780306406157', 'inproceedings'])
    byId('work-doc-type').value = 'article'
    await lookUp()
    expect(byId('work-doc-type').value).toBe('article')
  })

  it('names the file the library has already and sends no request', async () => {
    vi.mocked(findAlikeWorks).mockResolvedValue([{ id: 'W-9', title: 'Harbour records', author: 'Marin', year: '1998', folder: null, match: 'same' }])
    field('work-identifier', '10.1000/tide')
    await lookUp()
    expect(lookupMetadata).not.toHaveBeenCalled()
    expect(document.querySelector('.prks-create-section--source [data-prks-alike] a')?.getAttribute('href')).toBe('#/works/W-9')
  })

  it.each([
    [new PrksApiError('no', 404, 'LOOKUP_NOT_FOUND'), 'Crossref does not know this DOI.'],
    [new PrksApiError('no', 502, 'LOOKUP_UNAVAILABLE'), 'Crossref does not answer now.'],
    [new TypeError('offline'), 'PRKS has no connection'],
  ])('says why nothing came: %s', async (error, message) => {
    vi.mocked(lookupMetadata).mockRejectedValue(error)
    field('work-identifier', '10.1000/tide')
    await lookUp()
    expect(failure()).toContain(message)
    expect(byId('work-doi').value).toBe('10.1000/tide')
  })

  it('ignores an answer for a number that is no longer typed', async () => {
    let answer: (value: never) => void = () => {}
    vi.mocked(lookupMetadata).mockReturnValue(new Promise(resolve => { answer = resolve }))
    field('work-identifier', '10.1000/tide')
    await lookUp()
    field('work-identifier', '10.1000/other')
    answer(FOUND as never)
    await flushPromises()
    expect([card(), byId('work-title').value]).toEqual([undefined, ''])
  })

  it('says that the text is no DOI or ISBN, and asks for a title', async () => {
    field('work-identifier', '978-0-19-511789-1')
    byId('work-identifier').dispatchEvent(new Event('blur'))
    await nextTick()
    expect(byId('work-identifier-error').textContent).toContain('not a DOI or an ISBN')
    byId('save-work-btn').click()
    await flushPromises()
    expect(byId('work-title-error').textContent).toBe('Enter a title.')
    expect(document.activeElement?.id).toBe('work-title')
  })

  it('starts with the number that Search or jump hands over', async () => {
    startNewFileWith('10.1000/tide')
    open()
    await flushPromises()
    expect([byId('work-identifier').value, byId('work-source-kind').value, byId('work-doi').value]).toEqual(['10.1000/tide', 'reference', '10.1000/tide'])
    open()
    await flushPromises()
    expect([byId('work-identifier').value, byId('work-source-kind').value]).toEqual(['', ''])
  })
})

describe('New File on paper', () => {
  const FOUND = {
    kind: 'isbn', value: '9780195117899', service: { name: 'Open Library', host: 'openlibrary.org' },
    fields: { title: 'Harbour atlas', author_text: 'Marin, Ana', year: '1998', publisher: 'Coast', isbn: '9780195117899' },
  }
  const type = (id: string, value: string) => {
    byId(id).value = value
    byId(id).dispatchEvent(new Event('input', { bubbles: true }))
  }
  const create = vi.fn(async (_fields: unknown, _options: unknown) => ({ create: { entity_id: 'W-1' } }))
  const scanButton = () => document.querySelector<HTMLElement>('[data-scan-barcode]')

  beforeEach(async () => {
    vi.stubGlobal('prksGenerateEntityId', () => 'P-NEW')
    vi.stubGlobal('prksParsePublishedDateInput', (raw: string) => (raw === '12/01/2027' ? '2027-01-12' : ''))
    vi.stubGlobal('prksCreateWorkDurably', create)
    vi.stubGlobal('prksNavigate', vi.fn())
    vi.mocked(lookupMetadata).mockReset().mockResolvedValue(FOUND as never)
    vi.mocked(readCopyPlaces).mockReset().mockResolvedValue(['Home, shelf 3', 'City library'])
    vi.mocked(openCamera).mockReset().mockResolvedValue({ getTracks: () => [] } as never)
    vi.mocked(readIsbn).mockReset().mockResolvedValue('9780195117899')
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    create.mockClear()
    startNewFileOnPaper()
    open()
    await flushPromises()
  })

  afterEach(async () => {
    hideDialogs()
    dialogsClosed()
    await flushPromises()
  })

  it('looks the scanned book up, and saves it with its place and the day it goes back', async () => {
    scanButton()!.click()
    await flushPromises()
    expect(lookupMetadata).toHaveBeenCalledExactlyOnceWith('isbn', '9780195117899', expect.anything())
    expect(document.querySelector('[data-isbn-scanner]')).toBeNull()
    document.querySelector<HTMLElement>('[data-place-suggestion]')!.click()
    type('work-borrowed-until', '12/01/2027')
    byId('save-work-btn').click()
    await flushPromises()
    expect(create.mock.calls[0][0]).toMatchObject({
      title: 'Harbour atlas', doc_type: 'book', isbn: '9780195117899', source: null,
      copy_kind: 'paper', copy_place: 'Home, shelf 3', borrowed_until: '2027-01-12',
    })
  })

  it('turns the camera off when the dialog closes', async () => {
    const stop = vi.fn()
    vi.mocked(openCamera).mockResolvedValue({ getTracks: () => [{ stop }] } as never)
    let scanned = (_isbn: string | null) => {}
    vi.mocked(readIsbn).mockReturnValue(new Promise(resolve => { scanned = resolve }))
    scanButton()!.click()
    await flushPromises()
    expect(stop).not.toHaveBeenCalled()
    hideDialogs()
    dialogsClosed()
    await flushPromises()
    expect(stop).toHaveBeenCalled()
    scanned('9780195117899')
    await flushPromises()
    expect(lookupMetadata).not.toHaveBeenCalled()
  })

  it('starts the camera again only by its button after "I have it on paper" went off', async () => {
    vi.mocked(readIsbn).mockReturnValue(new Promise(() => {}))
    scanButton()!.click()
    await flushPromises()
    const onPaper = document.querySelector<HTMLInputElement>('[data-on-paper]')!
    onPaper.click()
    await flushPromises()
    onPaper.click()
    await flushPromises()
    expect(openCamera).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-isbn-scanner]')).toBeNull()
    expect(scanButton()).not.toBeNull()
  })

  it('takes a typed book when the camera is refused', async () => {
    vi.mocked(openCamera).mockRejectedValue(new ScanError('denied'))
    scanButton()!.click()
    await flushPromises()
    expect(document.querySelector('[data-scan-problem="denied"]')?.textContent).toContain('Type the number')
    type('work-title', 'Harbour atlas')
    type('work-borrowed-until', 'soon')
    byId('save-work-btn').click()
    await flushPromises()
    expect(byId('work-borrowed-until-error').textContent).toBe('Use dd/mm/yyyy.')
    expect(create).not.toHaveBeenCalled()
    type('work-borrowed-until', '')
    byId('save-work-btn').click()
    await flushPromises()
    expect(create.mock.calls[0][0]).toMatchObject({ title: 'Harbour atlas', doc_type: 'book', copy_kind: 'paper', copy_place: '', borrowed_until: '' })
  })

  it('saves no paper copy after the source changed', async () => {
    type('work-copy-place', 'Home')
    await press('[data-on-paper]')
    type('work-title', 'Harbour atlas')
    byId('save-work-btn').click()
    await flushPromises()
    expect(create.mock.calls[0][0]).toMatchObject({ doc_type: 'article' })
    expect(create.mock.calls[0][0]).not.toHaveProperty('copy_kind')
  })
})

describe('New File sources', () => {
  const pick = async (...files: File[]) => {
    Object.defineProperty(byId('work-file'), 'files', { value: files, configurable: true })
    byId('work-file').dispatchEvent(new Event('change'))
    await vi.waitFor(() => expect(byId('work-file-error').textContent! + byId('work-source-kind').value).not.toBe(''))
  }
  const create = vi.fn(async (_fields: unknown, _options: unknown) => ({ create: { entity_id: 'W-1' } }))

  beforeEach(async () => {
    create.mockClear()
    vi.stubGlobal('prksCreateWorkDurably', create)
    vi.stubGlobal('prksNavigate', vi.fn())
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ title: 'Lecture', author: 'Channel', seconds: null, picture_url: '', picture: null })))
    open()
    await flushPromises()
  })

  it('names what a file is and keeps the first step', async () => {
    await pick(new File(['RIFF\0\0\0\0AVI LIST'], 'talk.avi'))
    expect(byId('work-file-error').textContent).toContain('PRKS cannot play this kind of video (AVI). Make an MP4')
    expect(byId('work-source-kind').value).toBe('')
    expect(document.activeElement?.id).toBe('upload-drop-zone')
    await enter('nothing')
    expect(byId('work-file-error').textContent).toBe('')
    expect(byId('work-source-address-error').textContent).toContain('This is not an address')
  })

  it('keeps an entry with the link of a page that it cannot show', async () => {
    await enter('www.example.org/essay')
    expect(document.querySelector('[data-unknown-address]')?.textContent).toContain('pages from example.org')
    expect(create).not.toHaveBeenCalled()
    await press('[data-entry-with-link]')
    expect(document.activeElement?.id).toBe('work-title')
    byId('work-title').value = 'An essay'
    byId('save-work-btn').click()
    await flushPromises()
    expect(create.mock.calls[0]![0]).toMatchObject({ title: 'An essay', source: null, source_url: 'https://www.example.org/essay' })
  })

  it('asks a library when the address does not look like one of a IIIF manifest', async () => {
    let respond = (_response: Response) => {}
    const asked = vi.fn(() => new Promise<Response>((resolve) => { respond = resolve }))
    await enter('https://library.example/records/123.json')
    vi.stubGlobal('fetch', asked)
    await press('[data-address-as-library]')
    expect(byId('work-source-kind').value).toBe('library')
    expect(JSON.parse((asked.mock.calls as unknown as [string, RequestInit][])[0]![1].body as string)).toEqual({ url: 'https://library.example/records/123.json' })
    expect(byId('save-work-btn').disabled).toBe(true)
    respond(new Response(JSON.stringify({ error: 'No', code: 'IIIF_NOT_A_MANIFEST' }), { status: 422 }))
    await flushPromises()
    expect(byId('save-work-btn').disabled).toBe(false)
  })

  it('has no second address beside the player of the Internet Archive', async () => {
    const url = 'https://archive.org/details/talks'
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      source: 'archive', id: 'talks', url, medium: 'audio', fields: { title: 'Talks' }, rights: '', version: '', saving: 'none', why_not: 'no_pdf', playable: true, pages: null,
      picture_url: '', picture: null, pdfs: [], parts: [],
    })))
    await enter(url)
    const row = byId('work-pdf-source-url-row')
    expect(row.classList).toContain('hidden')
    document.querySelector<HTMLInputElement>('[name="new-file-item-keep"][value="entry"]')!.click()
    await nextTick()
    expect(row.classList).not.toContain('hidden')
    expect(byId('work-pdf-source-url').value).toBe(url)
  })

  it('changes only the title with the recording of an item, and forgets the choice at the next opening', async () => {
    const url = 'https://archive.org/details/talks'
    const parts = ['First', 'Second'].map((title) => ({ id: `talks/${title}.mp3`, name: `${title}.mp3`, title, seconds: null }))
    vi.stubGlobal('prksGenerateEntityId', () => 'P-NEW')
    vi.stubGlobal('fetchPersons', async () => [{ id: 'P-1', first_name: 'Edda', last_name: 'Berg' }])
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      source: 'archive', id: 'talks', url, medium: 'audio', fields: { title: 'Talks', author_text: 'Ana Marín' }, rights: '', version: '', saving: 'none', why_not: 'no_pdf', playable: true,
      pages: null, picture_url: '', picture: null, pdfs: [], parts,
    })))
    open()
    await flushPromises()
    await enter(url)
    const people = () => [...document.querySelectorAll('#upload-roles-list .prks-upload-person-row__profile')].map((one) => one.textContent?.trim())
    byId('upload-person-search').value = 'Edda'
    byId('upload-person-search').dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    document.querySelector('#person-results .result-item--person-pick')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    await nextTick()
    byId<HTMLSelectElement>('new-file-item-part').value = parts[1]!.id
    byId('new-file-item-part').dispatchEvent(new Event('change', { bubbles: true }))
    await flushPromises()
    expect(byId('work-title').value).toBe('Second')
    expect(people()).toEqual(['Ana Marín', 'Edda Berg'])

    vi.stubGlobal('fetch', async () => new Response('{}', { status: 502 }))
    open()
    await flushPromises()
    await enter(url)
    expect(byId('work-pdf-source-url-row').classList).not.toContain('hidden')
  })

  it('takes away what the source filled in, and keeps what somebody typed', async () => {
    await enter('https://youtu.be/one')
    expect([byId('work-source-kind').value, byId('work-title').value, byId('work-doc-type').value]).toEqual(['video', 'Lecture', 'online'])
    byId('work-year').value = '1998'
    await press('#upload-pdf-change-btn')
    expect(['work-source-kind', 'work-title', 'work-year', 'work-video-url', 'work-video-channel', 'work-source-address'].map(id => byId(id).value))
      .toEqual(['', '', '1998', '', '', ''])
    expect(document.activeElement?.id).toBe('upload-drop-zone')
    await enter('https://youtu.be/two')
    byId('work-title').value = 'Mine'
    await press('#upload-pdf-change-btn')
    expect(byId('work-title').value).toBe('Mine')
  })

  it('looks a DOI up once it is entered, and not when it is pasted', async () => {
    vi.mocked(lookupMetadata).mockReset().mockResolvedValue({
      kind: 'doi', value: '10.1000/tide', service: { name: 'Crossref', host: 'api.crossref.org' }, fields: { title: 'Harbour records' },
    } as never)
    const paste = (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: () => text } })
      byId('upload-drop-zone').dispatchEvent(event)
      return flushPromises()
    }
    await paste('10.1000/tide')
    expect([byId('work-source-address').value, byId('work-source-kind').value]).toEqual(['10.1000/tide', ''])
    expect(lookupMetadata).not.toHaveBeenCalled()
    await press('[data-look-up-source]')
    expect(lookupMetadata).toHaveBeenCalledOnce()
    expect([byId('work-source-kind').value, byId('work-title').value]).toEqual(['reference', 'Harbour records'])
    await press('[data-on-paper]')
    expect([byId('work-source-kind').value, byId('work-title').value, byId('work-doi').value]).toEqual(['paper', 'Harbour records', '10.1000/tide'])
    await press('#upload-pdf-change-btn')
    expect(byId('work-title').value).toBe('')
    await paste('https://youtu.be/one')
    expect(byId('work-source-kind').value).toBe('video')
  })

  it('sends several files to Files for Processing, and asks before it drops typed details', async () => {
    const close = vi.fn()
    const take = vi.fn()
    const confirm = vi.fn(async () => false)
    vi.stubGlobal('closeModals', close)
    vi.stubGlobal('prksModalHasUnsavedChanges', () => true)
    vi.stubGlobal('prksConfirmDestructive', confirm)
    const stop = receiveForProcessing(take)
    const files = [new File(['%PDF-1'], 'a.pdf'), new File(['%PDF-1'], 'b.pdf')]
    const drop = async () => {
      Object.defineProperty(byId('work-file'), 'files', { value: files, configurable: true })
      byId('work-file').dispatchEvent(new Event('change'))
      await flushPromises()
    }
    await drop()
    expect(confirm).toHaveBeenCalledOnce()
    expect([take.mock.calls.length, close.mock.calls.length]).toEqual([0, 0])
    confirm.mockResolvedValue(true)
    await drop()
    expect(take).toHaveBeenCalledExactlyOnceWith({ files, folderId: '' })
    expect(close).toHaveBeenCalledOnce()
    stop()
  })

  it('starts with the file and the Folder it was dropped on', async () => {
    startNewFileWithFiles([new File(['%PDF-1'], 'tide_log.pdf')], 'coast')
    open()
    await vi.waitFor(() => expect(byId('work-source-kind').value).toBe('pdf'))
    expect([byId('work-title').value, byId('work-folder-id').value]).toEqual(['tide log', 'coast'])
  })

  it('lets the second large source go on in the background after the first one is made', async () => {
    const files = [new File(['%PDF-1'], 'one.pdf'), new File(['%PDF-2'], 'two.pdf')]
    const done: (() => void)[] = []
    vi.mocked(saveNewFile).mockImplementation(async (form) => {
      form.setBusy(true)
      void form.createPdfWork(...[{}, files[0], {}] as unknown as Parameters<typeof form.createPdfWork>).catch(() => {})
      await new Promise<void>((resolve) => { done.push(resolve) })
    })
    for (const file of files) {
      hideDialogs()
      largeUploads.push({ file, key: file.name, sent: 0, waiting: false, finishing: false, after: null, from: null, stop: () => {} })
      startNewFileWithFiles([file], '')
      open()
      await vi.waitFor(() => expect(byId('work-source-kind').value).toBe('pdf'))
      await flushPromises()
      byId('work-title').value = 'Tides'
      byId('work-title').dispatchEvent(new Event('input', { bubbles: true }))
      expect(isDialogDirty('work-modal')).toBe(true)
      await press('#save-work-btn')
      expect(isDialogDirty('work-modal')).toBe(false)
    }
    done[0]!()
    await flushPromises()
    expect([isDialogDirty('work-modal'), !!document.querySelector('.new-file-going-up [role="status"]')]).toEqual([false, true])
    done[1]!()
    largeUploads.length = 0
    vi.mocked(saveNewFile).mockReset()
  })

  it('shows the upload of a large PDF that the user downloaded from its source', async () => {
    const url = 'https://archive.org/details/talks'
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      source: 'archive', id: 'talks', url, medium: 'book', fields: { title: 'Talks' }, rights: '', version: '', saving: 'by_hand', why_not: 'not_by_program', playable: false, pages: null,
      picture_url: '', picture: null, pdfs: [], parts: [],
    })))
    let end = () => {}
    vi.mocked(saveNewFile).mockImplementation(async (form) => {
      form.setBusy(true)
      await new Promise<void>((resolve) => { end = resolve })
    })
    await enter(url)
    await press('[value="file"]')
    const file = new File(['%PDF-1.7 x'], 'mine.pdf', { type: 'application/pdf' })
    const drop = Object.assign(new Event('drop', { bubbles: true, cancelable: true }), { dataTransfer: { files: [file] } })
    byId('upload-selected-file').dispatchEvent(drop)
    await vi.waitFor(() => expect(document.querySelector('[data-source-file]')?.textContent).toContain('mine.pdf'))
    largeUploads.push({ file, key: 'mine', sent: 0, waiting: false, finishing: false, after: null, from: null, stop: () => {} })
    await press('#save-work-btn')
    expect(document.querySelector('.new-file-going-up progress')?.getAttribute('aria-label')).toBe('Uploading mine.pdf')
    end()
    largeUploads.length = 0
    vi.mocked(saveNewFile).mockReset()
  })

  it('does not take the Folder of another pane for a file dropped on a page without one', async () => {
    window.location.hash = '#/folders/coast'
    try {
      startNewFileWithFiles([new File(['%PDF-1'], 'tide_log.pdf')], '')
      open()
      await vi.waitFor(() => expect(byId('work-source-kind').value).toBe('pdf'))
      expect(byId('work-folder-id').value).toBe('')
    } finally {
      window.location.hash = ''
    }
  })
})
