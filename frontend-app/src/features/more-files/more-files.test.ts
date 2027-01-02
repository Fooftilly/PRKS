import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MoreFile } from '../../api/more-files'
import * as processing from '../../api/processing-items'
import { processingItemRow } from '../../api/processing-items.fixtures'
import { readOnly } from '../library-role/role'
import { followPlaceLink, showFurtherFile } from '../places/open'
import { detailEditOwnerKey } from '../detail-edit-leave'
import { soundOfWork } from '../sound/recordings'
import WorkMainSurface from '../work/WorkMainSurface.vue'
import { addFiles } from './add'
import FileTable from './FileTable.vue'
import { MOST } from './table'
import FilePane from './FilePane.vue'
import { closeFile, heldFiles, openFile, putFiles, shownFile } from './files'
import { viewOf } from './kinds'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import MoreFilesCard from './MoreFilesCard.vue'

enableAutoUnmount(afterEach)

/** What the page's sign-in scope tells its listeners; set before the import that listens. */
const scope = vi.hoisted(() => {
  const listeners: ((event: { type?: string }) => void)[] = []
  window.prksBrowserScope = { subscribe: (listener) => { listeners.push(listener); return () => {} } }
  return { tell: (type: string) => { for (const listener of listeners) listener({ type }) } }
})

const id = (number: number) => `AS-${String(number).padStart(32, '0')}`
const file = (number: number, over: Partial<MoreFile> = {}): MoreFile => ({
  asset_id: id(number), name: `file ${number}.pdf`, kind: 'pdf', format: 'pdf', byte_size: 2048, url: `/api/assets/${id(number)}/content?v=1`,
  may_be_main: true, highlights: 0, passages: 0, made: 'm0', recording: null, ...over,
} as MoreFile)

let work = ''
let number = 0
let requests: { method: string; path: string; body: unknown; headers: Headers }[] = []
let answer: (method: string, path: string) => Response
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
const confirm = vi.fn(async () => true)

beforeEach(() => {
  work = `W-${++number}`
  requests = []
  readOnly.value = false
  confirm.mockClear()
  window.prksConfirmDialog = confirm
  window.prksConfirmDestructive = confirm
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit = {}) => {
    const { pathname, search } = new URL(String(url), location.origin)
    const method = init.method ?? 'GET'
    requests.push({ method, path: pathname + search, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body, headers: new Headers(init.headers) })
    return answer(method, pathname)
  })
})
afterEach(() => {
  closeFile('T1')
  vi.unstubAllGlobals()
  delete window.prksConfirmDialog
  delete window.prksConfirmDestructive
})

const show = (files: MoreFile[], main: string | null = id(99), sourceKind = 'pdf') => {
  putFiles(work, { changed: 1, files }, main)
  return mount(MoreFilesCard, { attachTo: document.body, props: { workId: work, ownerTabId: 'T1', sourceKind } })
}
async function choose(wrapper: ReturnType<typeof show>, name: string, action: string) {
  await wrapper.get(`[aria-label="More for ${name}"]`).trigger('keydown', { key: 'Enter' })
  await flushPromises()
  document.querySelector<HTMLElement>(`[data-file-action="${action}"]`)!.click()
  await flushPromises()
  await vi.waitFor(() => expect(document.querySelector('[data-file-action]')).toBeNull())
  await flushPromises()
}

it('opens what PRKS knows, and gives the rest for download only', async () => {
  const wrapper = show([file(1, { highlights: 3, passages: 1 }), file(2, { name: 'slides.html', kind: 'file', may_be_main: false })])
  expect(wrapper.text()).toContain('PDF · 2 KB')
  expect(wrapper.get('[data-file-made]').text()).toBe('3 highlights · 1 Passage')
  const link = wrapper.get(`a[data-file="${id(2)}"]`)
  expect(link.attributes()).toMatchObject({ href: `/api/assets/${id(2)}/content?v=1`, download: 'slides.html' })
  await wrapper.get(`button[data-file="${id(1)}"]`).trigger('click')
  expect(shownFile('T1', work)?.asset_id).toBe(id(1))
  expect(wrapper.get(`[data-file="${id(1)}"]`).attributes('aria-current')).toBe('true')
})

it.each([['a.csv', 'table'], ['a.TSV', 'table'], ['README.md', null], ['a.txt', null], ['a.svg', null], ['csv', null]])('shows %s as %s', (name, view) => {
  expect(viewOf({ kind: 'file', name })).toBe(view)
})

it('opens an e-book', () => {
  expect(viewOf({ kind: 'ebook', name: 'a.epub' })).toBe('ebook')
  expect(show([file(1, { name: 'letters.epub', kind: 'ebook' })]).text()).toContain('E-book')
})

it('gives a file another name', async () => {
  answer = () => json({ changed: 2, files: [file(1, { name: 'Supplement.pdf' })] })
  const wrapper = show([file(1)])
  await choose(wrapper, 'file 1.pdf', 'rename')
  const field = wrapper.get<HTMLInputElement>('input.prks-input')
  expect([field.element.selectionStart, field.element.selectionEnd]).toEqual([0, 6])
  await field.setValue('Supplement.pdf')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(requests[0]).toMatchObject({ method: 'PUT', path: `/api/works/${work}/files/${id(1)}`, body: { name: 'Supplement.pdf', changed: 1 } })
  expect(wrapper.text()).toContain('Supplement.pdf')
  expect(wrapper.find('form').exists()).toBe(false)
})

it('keeps what was typed while the name was saved', async () => {
  let end: () => void = () => {}
  answer = (() => new Promise<Response>((resolve) => { end = () => resolve(json({ changed: 2, files: [file(1, { name: 'Supplement' })] })) })) as never
  const wrapper = show([file(1)])
  await choose(wrapper, 'file 1.pdf', 'rename')
  const field = wrapper.get<HTMLInputElement>('input.prks-input')
  await field.setValue('Supplement')
  await wrapper.get('form').trigger('submit')
  await field.setValue('Supplement B')
  end()
  await flushPromises()
  expect(wrapper.get<HTMLInputElement>('input.prks-input').element.value).toBe('Supplement B')
  answer = () => json({ changed: 3, files: [file(1, { name: 'Supplement B' })] })
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(requests[1]!.body).toEqual({ name: 'Supplement B', changed: 2 })
  expect(wrapper.find('form').exists()).toBe(false)
})

it.each(['a read', 'a refusal'])('tells a name that another member gave meanwhile, known from %s, before it is replaced', async (from) => {
  const theirs = { changed: 5, files: [file(1, { name: 'Theirs.pdf' })] }
  const wrapper = show([file(1)])
  await choose(wrapper, 'file 1.pdf', 'rename')
  await wrapper.get('input.prks-input').setValue('Mine.pdf')
  if (from === 'a read') putFiles(work, theirs)
  answer = (method) => (method === 'GET' ? json({ ...theirs, main: id(99) }) : json({ error: { code: 'FILES_CHANGED', message: 'x' }, more_files: theirs }, 409))
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(requests.filter(({ method }) => method === 'PUT')).toHaveLength(from === 'a read' ? 0 : 1)
  expect(wrapper.text()).toContain('Somebody named this file “Theirs.pdf” meanwhile.')
  expect(wrapper.get<HTMLInputElement>('input.prks-input').element.value).toBe('Mine.pdf')
  requests = []
  answer = () => json({ changed: 6, files: [file(1, { name: 'Mine.pdf' })] })
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(requests[0]!.body).toEqual({ name: 'Mine.pdf', changed: 5 })
  expect(wrapper.find('form').exists()).toBe(false)
})

it('keeps a typed name while the Details show another source, and warns before the page goes', async () => {
  const wrapper = show([file(1), file(2)])
  await choose(wrapper, 'file 1.pdf', 'rename')
  await choose(wrapper, 'file 2.pdf', 'rename')
  expect(wrapper.findAll('form')).toHaveLength(2)
  expect(pageLeaveGuard().held()).toEqual([])
  await wrapper.get('input.prks-input').setValue('Supplement')
  expect(pageLeaveGuard().held()).toEqual(['file-name'])
  wrapper.unmount()
  const again = mount(MoreFilesCard, { attachTo: document.body, props: { workId: work, ownerTabId: 'T1', sourceKind: 'pdf' } })
  expect(again.findAll<HTMLInputElement>('input.prks-input').map(({ element }) => element.value)).toEqual(['Supplement'])
  await again.get('form').trigger('keydown', { key: 'Escape' })
  expect([again.find('form').exists(), pageLeaveGuard().held()]).toEqual([false, []])
})

it('says what goes with a deleted file, and shows what another member changed first', async () => {
  answer = () => json({ error: { code: 'FILES_CHANGED', message: 'x' }, more_files: { changed: 5, files: [file(1, { passages: 1 }), file(3)] } }, 409)
  const passages = vi.fn()
  vi.stubGlobal('prksPassageSourceChanged', passages)
  const marks = ['prksMarkWorkBrowseDisplayChanged', 'prksMarkFoldersDomainChanged', 'prksMarkPeopleDomainChanged', 'prksMarkArgumentsDomainChanged']
    .map((name) => { const mark = vi.fn(); vi.stubGlobal(name, mark); return mark })
  const wrapper = show([file(1, { highlights: 2, passages: 1 })])
  await choose(wrapper, 'file 1.pdf', 'delete')
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('2 highlights') }))
  expect(requests[0]).toMatchObject({ method: 'DELETE', path: `/api/works/${work}/files/${id(1)}?changed=1&made=m0` })
  expect(wrapper.findAll('[data-file]')).toHaveLength(2)
  expect(wrapper.text()).toContain('Somebody changed the files meanwhile.')
  expect(passages).not.toHaveBeenCalled()
  answer = () => json({ changed: 6, files: [file(3)] })
  await choose(wrapper, 'file 1.pdf', 'delete')
  expect(passages.mock.calls).toEqual([[work, id(1)]])
  expect(marks.map((mark) => mark.mock.calls.length)).toEqual([1, 1, 1, 1])
})

it('puts a file in the place of the main one that the user saw', async () => {
  answer = () => json({ changed: 2, files: [file(99)] })
  const cited = vi.fn()
  vi.stubGlobal('prksMarkArgumentsDomainChanged', cited)
  const wrapper = show([file(1, { passages: 1 })])
  await choose(wrapper, 'file 1.pdf', 'main')
  expect(cited).toHaveBeenCalledOnce()
  expect(requests[0]).toMatchObject({ method: 'PUT', path: `/api/works/${work}/main-file`, body: { asset_id: id(1), instead_of: id(99), changed: 1 } })
  expect(wrapper.text()).toContain('file 99.pdf')
})

it.each([
  ['the same page shows the source again', () => {}, null, 1],
  ['another page of the tab keeps its file', (pane: { generation: number }) => { pane.generation += 1 }, 2, 0],
])('after the change, %s', async (_name, meanwhile, kept, shownAgain) => {
  const pane = { generation: 4, lastResolvedRoute: { canonicalHash: '#/works/W' } }
  const navigate = vi.fn()
  vi.stubGlobal('prksGetTabContext', () => pane)
  vi.stubGlobal('prksNavigate', navigate)
  let respond = (_response: Response) => {}
  answer = () => new Promise<Response>((resolve) => { respond = resolve }) as never
  const wrapper = show([file(1)])
  openFile('T1', work, id(1))
  await choose(wrapper, 'file 1.pdf', 'main')
  meanwhile(pane)
  const other = `${work}-other`
  if (kept) {
    putFiles(other, { changed: 1, files: [file(kept)] }, id(97))
    openFile('T1', other, id(kept))
  }
  respond(json({ changed: 2, files: [file(99)] }))
  await flushPromises()
  expect([shownFile('T1', other)?.asset_id, navigate.mock.calls.length]).toEqual([kept ? id(kept) : undefined, shownAgain])
})

it('shows the source again in the other panes that have it', async () => {
  const navigate = vi.fn()
  const pane = (tabId: string, id: string, mounted = true) => ({ tabId, mounted, getEntity: () => ({ id }), lastResolvedRoute: { canonicalHash: `#/works/${id}` } })
  const panes = [pane('T1', work), pane('T2', work), pane('T3', 'W-other'), pane('T4', work, false)]
  vi.stubGlobal('prksGetTabContext', () => panes[0])
  vi.stubGlobal('prksForEachLiveTabContext', (run: (one: unknown) => void) => { panes.forEach(run) })
  vi.stubGlobal('prksNavigate', navigate)
  answer = () => json({ changed: 2, files: [file(99)] })
  await choose(show([file(1)]), 'file 1.pdf', 'main')
  expect(navigate.mock.calls.map(([hash, { tabId }]) => [hash, tabId])).toEqual([[`#/works/${work}`, 'T2'], [`#/works/${work}`, 'T1']])
})

it('reads the main file again after another member replaced it, so that the next try works', async () => {
  let first = true
  answer = (method) => {
    if (method === 'GET') return json({ id: work, primary_asset_id: id(98), more_files: { changed: 5, files: [file(1), file(99)] } })
    if (!first) return json({ changed: 6, files: [file(98), file(99)] })
    first = false
    return json({ error: { code: 'FILES_CHANGED', message: 'x' }, more_files: { changed: 5, files: [file(1), file(99)] } }, 409)
  }
  const wrapper = show([file(1)])
  await choose(wrapper, 'file 1.pdf', 'main')
  await flushPromises()
  expect(wrapper.text()).toContain('Somebody changed the files meanwhile.')
  await choose(wrapper, 'file 1.pdf', 'main')
  expect(requests.filter(({ method }) => method === 'PUT').map(({ body }) => body)).toEqual([
    { asset_id: id(1), instead_of: id(99), changed: 1 }, { asset_id: id(1), instead_of: id(98), changed: 5 }])
})

describe('the highlights of a further PDF', () => {
  const viewer = { destroy: vi.fn() }
  const project = vi.fn(async () => ({}))
  const snapshot = (materialized: number, missing: string[] = []) => ({
    items: [{ id: 'mark-1' }], known_absent: { gone: 3 }, canonical_annotation_set_revision: 4,
    materialized_pdf_annotation_revision: materialized, pdf_missing_annotation_ids: missing,
  })
  async function pane(reply: Response) {
    answer = () => reply
    project.mockClear()
    vi.stubGlobal('prksMountPdfPreview', async () => viewer)
    vi.stubGlobal('prksReconcileViewerAnnotations', project)
    const shown = mount(FilePane, { props: { workId: work, file: file(7), title: 'Letters' } })
    await flushPromises()
    expect(requests.map(({ path }) => path)).toEqual([`/api/works/${work}/annotations-snapshot?asset_id=${id(7)}`])
    return shown.find('[data-file-old-highlights]').exists()
  }

  it.each([['are older', snapshot(2)], ['lack one', snapshot(4, ['mark-1'])]])('come from the server when those in its bytes %s', async (_name, saved) => {
    expect(await pane(json(saved))).toBe(false)
    expect(project.mock.calls).toEqual([[viewer, saved.items, { knownAbsent: saved.known_absent }]])
  })

  it('stay as they are when its bytes hold all of them', async () => {
    expect(await pane(json(snapshot(4)))).toBe(false)
    expect(project).not.toHaveBeenCalled()
  })

  it('are called old when the server does not answer or the reader refuses one', async () => {
    expect(await pane(json({ error: 'No' }, 404))).toBe(true)
    requests = []
    project.mockRejectedValueOnce(new Error('refused'))
    expect(await pane(json(snapshot(2)))).toBe(true)
  })
})

it('goes on in a further recording where the member stopped on another device', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const open = vi.fn((_id: string, left: unknown) => left)
  vi.stubGlobal('prksReadingPlaces', { open, save: vi.fn() })
  const recording = { url: '/x', format: 'mp3', content_type: 'audio/mpeg', byte_size: 9, duration_ms: 600_000, bars: null, transcripts: [], changed: 0, left_out: false, cover: null, marks: [] }
  const talk = file(7, { name: 'talk.mp3', kind: 'sound', recording, reading_place: { page: 121, read_at: '2027-01-01T10:00:00.000000Z' } } as never)
  const pane = mount(FilePane, { attachTo: document.body, props: { workId: work, file: talk, title: 'Letters' } })
  expect(open).toHaveBeenCalledWith(id(7), talk.reading_place)
  expect(pane.text()).toContain('2:00')
})

it('asks before a mark that is being typed goes with its file', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const leave = vi.fn(async () => false)
  window.prksConfirmUnsavedRouteLeave = leave
  const recording = { url: '/x', format: 'mp3', content_type: 'audio/mpeg', byte_size: 9, duration_ms: 9000, bars: null, transcripts: [], changed: 0, left_out: false, cover: null,
    marks: [{ id: `MK-${'1'.repeat(32)}`, at_ms: 0, name: 'Start', revision: 1 }] }
  const talk = file(1, { name: 'talk.mp3', kind: 'sound', format: 'mp3', recording } as never)
  putFiles(work, { changed: 1, files: [talk, file(2)] }, id(99))
  openFile('T1', work, id(1))
  const pane = mount(FilePane, { attachTo: document.body, props: { workId: work, file: talk, title: 'Letters' }, global: { provide: { [detailEditOwnerKey as symbol]: { tabId: 'T1' } } } })
  await pane.get('[data-mark-edit]').trigger('click')
  await pane.get('[data-mark-name]').setValue('The question')
  openFile('T1', work, id(2))
  await pane.get('[data-file-back]').trigger('click')
  await flushPromises()
  expect([leave.mock.calls.length, shownFile('T1', work)?.asset_id, pane.emitted('close')]).toEqual([2, id(1), undefined])
  answer = () => json({ changed: 2, files: [file(2), file(99)] })
  const card = mount(MoreFilesCard, { attachTo: document.body, props: { workId: work, ownerTabId: 'T1', sourceKind: 'pdf' } })
  await choose(card, 'talk.mp3', 'main')
  expect([leave.mock.calls.length, requests.length, shownFile('T1', work)?.asset_id]).toEqual([3, 0, id(1)])
  card.unmount()
  const beside = mount(MoreFilesCard, { attachTo: document.body, props: { workId: work, ownerTabId: 'T2', sourceKind: 'pdf' } })
  await choose(beside, 'talk.mp3', 'main')
  expect([leave.mock.calls.length, requests.length]).toEqual([4, 0])
  beside.unmount()
  leave.mockResolvedValue(true)
  openFile('T1', work, id(2))
  await flushPromises()
  expect(shownFile('T1', work)?.asset_id).toBe(id(2))
  delete window.prksConfirmUnsavedRouteLeave
})

it('takes no edits in the panes that close when their file becomes the main one', async () => {
  const files = [file(1, { name: 'a.txt', kind: 'file' }), file(2, { name: 'b.txt', kind: 'file' })]
  const pane = (tabId: string, at: number) => mount(FilePane, { props: { workId: work, file: files[at]!, title: 'Letters' }, global: { provide: { [detailEditOwnerKey as symbol]: { tabId } } } })
  const [own, same, other] = [pane('T1', 1), pane('T2', 0), pane('T2', 1)]
  const closed = () => [own, same, other].map((one) => one.attributes('inert') !== undefined)
  const card = show(files)
  let refuse = (_error: unknown) => {}
  vi.stubGlobal('fetch', () => new Promise((_resolve, reject) => { refuse = reject }))
  await choose(card, 'a.txt', 'main')
  expect(closed()).toEqual([true, true, false])
  refuse(new TypeError('offline'))
  await flushPromises()
  expect(closed()).toEqual([false, false, false])
})

it('stops the video that a further file covers', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  answer = () => json({}, 404)
  const proto = HTMLMediaElement.prototype
  vi.spyOn(proto, 'load').mockImplementation(() => {})
  vi.spyOn(proto, 'play').mockImplementation(async function (this: HTMLMediaElement) { this.dispatchEvent(new Event('playing')) })
  const pause = vi.spyOn(proto, 'pause').mockImplementation(() => {})
  const sound = soundOfWork({ id: work, recording: { url: `/api/assets/${id(99)}/content?v=1`, format: 'mp4', content_type: 'video/mp4', byte_size: 9, duration_ms: 9000, bars: null, marks: [], transcripts: [], changed: 0, left_out: false, cover: '' }, primary_asset_id: id(99) })
  putFiles(work, { changed: 1, files: [file(2, { name: 'a.xyz', kind: 'file' })] }, id(99))
  const pane = mount(WorkMainSurface, {
    attachTo: document.body, global: { provide: { [detailEditOwnerKey as symbol]: { tabId: 'T1' } } },
    props: { workId: work, kind: 'video_file', sound, showHeader: false, title: 'Lecture', docType: 'video', relSummaryParts: [], hasFile: false, video: null, book: null, pictures: null, dated: '', permission: '', paper: '', webPage: '' },
  })
  await pane.get('[data-sound-play]').trigger('click')
  await flushPromises()
  pause.mockClear()
  openFile('T1', work, id(2))
  await flushPromises()
  expect(pause).toHaveBeenCalledOnce()
  expect(pane.find('video').exists()).toBe(true)
  vi.restoreAllMocks()
})

it('says that a table is too large to show, and still lets it be saved', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  answer = () => new Response('a,b\n'.repeat(MOST.rows + 2))
  const wrapper = mount(FileTable, { props: { file: file(1, { name: 'ships.csv', kind: 'file' }) } })
  await vi.waitFor(() => expect(wrapper.text()).toContain('up to 200,000 rows, 1,000 columns and 2,000,000 cells'))
  expect(wrapper.find('[data-file-table]').exists()).toBe(false)
})

it.each(['text/csv', 'text/plain', ''])('keeps a table that the system calls %j for the table viewer', async (type) => {
  const up = vi.spyOn(processing, 'uploadProcessingItem').mockRejectedValue(new TypeError('offline'))
  addFiles(work, [new File(['a,b\n1,2\n'], 'ships.csv', { type })])
  await vi.waitFor(() => expect(up).toHaveBeenCalled())
  expect(up.mock.calls[0]![0].type).toBe('application/octet-stream')
  up.mockRestore()
})

it('does not offer the place of a main file that cannot leave it', async () => {
  const wrapper = show([file(1)], id(99), 'pictures')
  await wrapper.get('[aria-label="More for file 1.pdf"]').trigger('keydown', { key: 'Enter' })
  await flushPromises()
  expect([...document.querySelectorAll<HTMLElement>('[data-file-action]')].map((entry) => entry.dataset.fileAction)).toEqual(['download', 'rename', 'delete'])
})

/** Answers what goes up, which the page sends with XMLHttpRequest. */
function uploads() {
  const post = async (path: string, headers: Headers) => {
    requests.push({ method: 'POST', path, body: null, headers })
    return answer('POST', path)
  }
  vi.stubGlobal('XMLHttpRequest', class {
    path = ''
    status = 0
    responseText = ''
    headers = new Headers()
    upload = {}
    onload = () => {}
    open(_method: string, url: string) { this.path = new URL(url, location.origin).pathname }
    setRequestHeader(name: string, value: string) { this.headers.set(name, value) }
    getAllResponseHeaders() { return 'content-type: application/json' }
    async send() {
      const response = await post(this.path, this.headers)
      this.status = response.status
      this.responseText = await response.text()
      this.onload()
    }
  })
}

async function pick(wrapper: ReturnType<typeof show>, ...files: File[]) {
  const picker = wrapper.get<HTMLInputElement>('[data-file-picker]')
  Object.defineProperty(picker.element, 'files', { value: files })
  Object.defineProperty(picker.element, 'value', { value: '', writable: true })
  await picker.trigger('change')
}

it('adds several files, one after the other, and keeps the one that was refused', async () => {
  answer = (method, path) => {
    if (method === 'GET') return json({ id: work, primary_asset_id: id(99), more_files: { changed: 3, files: [file(1, { name: 'data.xyz', kind: 'file' })] } })
    if (requests.filter((one) => one.path === path).length === 1) return json({ error: { code: 'MALWARE_FOUND', message: 'The file is not safe.' } }, 422)
    return json({ created: true, duplicates: {}, item: { ...processingItemRow(), status: 'imported', draft: null, imported_work_id: work } }, 201)
  }
  uploads()
  const wrapper = show([])
  await pick(wrapper, new File(['bad'], 'bad.xyz'), new File(['FLV\x01 good'], 'data.xyz', { type: 'video/mp4' }))
  await vi.waitFor(() => expect(wrapper.find('[data-file]').exists()).toBe(true))
  const sent = requests.filter((one) => one.method === 'POST')
  expect(sent).toHaveLength(2)
  expect(sent[1]!.headers.get('PRKS-Work-Id')).toBe(work)
  expect(sent[1]!.headers.get('Content-Type')).toBe('application/octet-stream')
  expect(wrapper.get('[role="alert"]').text()).toContain('bad.xyz')
  await wrapper.get('[data-files-adding]').findAll('button').find((one) => one.text() === 'Leave out')!.trigger('click')
  expect(wrapper.find('[data-files-adding]').exists()).toBe(false)
})

it('keeps a picture that the server cannot read as a file, also after a lost answer', async () => {
  let posts = 0
  answer = (method) => {
    if (method === 'GET') return json({ id: work, primary_asset_id: id(99), more_files: { changed: 3, files: [file(1, { name: 'depth.tif', kind: 'file' })] } })
    posts += 1
    if (posts === 1) return json({ error: 'PROCESSING_PICTURE_UNREADABLE', code: 'PROCESSING_PICTURE_UNREADABLE', message: 'PRKS cannot read this picture.' }, 422)
    if (posts === 2) return json({ error: { code: 'INTERNAL', message: 'The server has a problem.' } }, 500)
    return json({ created: false, duplicates: {}, item: { ...processingItemRow(), status: 'imported', draft: null, imported_work_id: work } }, 200)
  }
  uploads()
  const wrapper = show([])
  await pick(wrapper, new File(['II*\0 three floats'], 'depth.tif'))
  await vi.waitFor(() => expect(wrapper.find('[role="alert"]').exists()).toBe(true))
  await wrapper.get('[data-files-adding]').findAll('button').find((one) => one.text() === 'Retry')!.trigger('click')
  await vi.waitFor(() => expect(wrapper.find('[data-file]').exists()).toBe(true))
  const sent = requests.filter((one) => one.method === 'POST')
  expect(sent.map((one) => one.headers.get('Content-Type'))).toEqual(['image/tiff', 'application/octet-stream', 'application/octet-stream'])
  expect(new Set(sent.map((one) => one.headers.get('Idempotency-Key'))).size).toBe(1)
})

it('lets a Reader open and download, and hides an empty card', async () => {
  readOnly.value = true
  const wrapper = show([file(1)])
  expect(wrapper.find('[data-file-add]').exists()).toBe(false)
  await wrapper.get('[aria-label="More for file 1.pdf"]').trigger('keydown', { key: 'Enter' })
  await flushPromises()
  expect([...document.querySelectorAll<HTMLElement>('[data-file-action]')].map((entry) => entry.dataset.fileAction)).toEqual(['download'])
  putFiles(work, { changed: 2, files: [] })
  await flushPromises()
  expect(wrapper.find('[data-more-files]').exists()).toBe(false)
})

it('shows the list of a restored backup, although it is older', () => {
  const shown = () => [heldFiles(work)!.files.map((one) => one.asset_id), heldFiles(work)!.main]
  putFiles(work, { changed: 5, files: [file(1)] }, id(99))
  putFiles(work, { changed: 4, files: [file(2)] }, id(98))
  scope.tell('role')
  expect(shown()).toEqual([[id(1)], id(99)])
  scope.tell('epoch')
  expect(shown()).toEqual([[id(2)], id(98)])
  putFiles(work, { changed: 3, files: [] }, id(97))
  expect(shown()).toEqual([[], id(97)])
})

it('keeps the newer list when an older record arrives after it', () => {
  putFiles(work, { changed: 5, files: [file(1)] }, id(99))
  putFiles(work, { changed: 4, files: [file(2)] }, id(98))
  expect(heldFiles(work)).toMatchObject({ changed: 5, main: id(99), files: [{ asset_id: id(1) }] })
})

it.each(['file', 'page'] as const)('makes room for the file when the notes with the link fill the pane: %s', (kind) => {
  putFiles(work, { changed: 1, files: [file(1)] }, id(99))
  const root = document.createElement('div')
  root.innerHTML = '<div class="work-workspace"><div class="work-pdf-pane"></div></div>'
  root.getClientRects = () => [{}] as unknown as DOMRectList
  const made = vi.fn()
  root.firstElementChild!.addEventListener('prks:work-pdf-reveal', made)
  vi.stubGlobal('prksForEachLiveTabContext', (run: (one: unknown) => void) => { run({ tabId: 'T1', root, getEntity: () => ({ id: work }) }) })
  vi.stubGlobal('prksAlertMessage', vi.fn())
  const link = Object.assign(document.createElement('a'), { href: `#/works/${work}` })
  link.dataset.prksPlace = kind === 'file' ? `file=${id(1)}` : 'page=2'
  expect(followPlaceLink(link, 'T1')).toBe('shown')
  expect(made).toHaveBeenCalledOnce()
  closeFile('T1')
  vi.unstubAllGlobals()
})

it('opens the file of a link, and says when it is gone', () => {
  const said = vi.fn()
  window.prksAlertMessage = said
  putFiles(work, { changed: 1, files: [file(1)] }, id(99))
  showFurtherFile('T1', work, { kind: 'file', file: id(1) })
  expect(shownFile('T1', work)?.asset_id).toBe(id(1))
  showFurtherFile('T1', work, { kind: 'file', file: id(99) })
  expect(shownFile('T1', work)).toBeNull()
  expect(said).not.toHaveBeenCalled()
  showFurtherFile('T1', work, { kind: 'file', file: id(7) })
  expect(said).toHaveBeenCalledOnce()
  delete window.prksAlertMessage
})
