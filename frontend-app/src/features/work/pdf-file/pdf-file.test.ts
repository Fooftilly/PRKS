import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installCoordinator, removeCoordinator } from '../../../api/coordinator.fixtures'
import { prksCoordinatedMutation } from '../../../api/http'
import { processingItemRow } from '../../../api/processing-items.fixtures'
import PrksPdfNotice from '../../../components/PrksPdfNotice.vue'
import { readOnly } from '../../library-role/role'
import { giveNewFilePages } from '../../pictures/library-pages'
import { registerTriedManifests, triedManifests } from '../../pictures/tried-manifests'
import WorkPdfEmpty from './WorkPdfEmpty.vue'
import WorkPdfProblem, { type PdfProblem } from './WorkPdfProblem.vue'
import '../../../../../frontend/js/research-links.js'

type Answer = { status: number; body: unknown } | 'lost'
let answers: Record<string, Answer>
let sent: { url: string; method: string; body: unknown }[]
const navigate = vi.fn()
let wrapper: VueWrapper | null = null

beforeEach(() => {
  sent = []
  readOnly.value = false
  answers = {}
  const answered = vi.fn(async (url: string, init: RequestInit = {}) => {
    sent.push({ url, method: init.method ?? 'GET', body: init.body })
    const answer = answers[url] ?? { status: 404, body: { error: 'missing' } }
    if (answer === 'lost') throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(answer.body), { status: answer.status })
  })
  vi.stubGlobal('fetch', answered)
  installCoordinator(answered)
  vi.stubGlobal('prksNavigate', navigate)
  vi.stubGlobal('prksContextFromElement', () => ({ tabId: 'tab-2', lastResolvedRoute: { canonicalHash: '#/works/W1' } }))
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  navigate.mockReset()
  removeCoordinator()
  vi.unstubAllGlobals()
})

const changes = () => sent.filter((request) => request.method === 'POST')
const pdf = () => new File(['%PDF-1.7'], 'a.pdf', { type: 'application/pdf' })
const button = (name: string) => wrapper!.findAll('button').find((one) => one.text() === name)!

async function empty() {
  wrapper = mount(WorkPdfEmpty, { props: { workId: 'W1', paper: '' }, attachTo: document.body })
  await flushPromises()
}

async function problem(value: PdfProblem) {
  wrapper = mount(WorkPdfProblem, { props: { workId: 'W1', problem: value }, attachTo: document.body })
  await flushPromises()
}

async function drop(file: File) {
  await wrapper!.trigger('drop', { dataTransfer: { files: [file], types: ['Files'] } })
  await flushPromises()
}

describe('a Work without a file', () => {
  it('sends a dropped PDF as the first one and shows the Work again in its own tab', async () => {
    answers['/api/works/W1/pdf?first=true'] = { status: 200, body: { file_path: '/api/assets/A/content' } }
    await empty()
    const file = pdf()
    await drop(file)
    expect(changes()).toEqual([{ url: '/api/works/W1/pdf?first=true', method: 'POST', body: file }])
    expect(navigate).toHaveBeenCalledWith('#/works/W1', { replace: true, tabId: 'tab-2' })
  })

  it('makes every cached view that shows the file read the server again, once it is stored', async () => {
    const marks = ['prksOfflineMarkEntityChanged', 'prksMarkWorkBrowseDisplayChanged', 'prksMarkFoldersDomainChanged',
      'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged', 'prksPassageSourceChanged']
    const marked: string[] = []
    for (const name of marks) vi.stubGlobal(name, () => marked.push(name))
    answers['/api/works/W1/pdf?first=true'] = { status: 415, body: { error: 'refused', code: 'PDF_NOT_A_PDF' } }
    await empty()
    await drop(pdf())
    expect(marked).toEqual([])
    answers['/api/works/W1/pdf?first=true'] = { status: 200, body: { file_path: '/api/assets/A/content' } }
    await drop(pdf())
    expect(marked).toEqual(marks)
  })

  it.each([
    ['PDF_NOT_A_PDF', 415, 'This file is not a PDF. The entry is unchanged.'],
    ['PDF_UPLOAD_TOO_LARGE', 413, 'This PDF is larger than the upload limit. The entry is unchanged.'],
    ['WORK_HAS_FILE', 409, 'This entry has a file already. Reload the page to see it.'],
  ])('says why %s kept the entry as it was', async (code, status, text) => {
    answers['/api/works/W1/pdf?first=true'] = { status, body: { error: 'refused', code } }
    await empty()
    await drop(pdf())
    expect(wrapper!.get('[data-prks-pdf-file-error]').text()).toBe(text)
    expect(navigate).not.toHaveBeenCalled()
    expect(button('Add a PDF').attributes('disabled')).toBeUndefined()
  })

  it('gives the chosen waiting PDF to the entry', async () => {
    const waiting = processingItemRow({ id: 'PI-1', original_filename: 'human-condition.pdf', revision: 4 })
    const row = { ...waiting, draft: { ...waiting.draft, title: 'The Human Condition', author_text: 'Arendt', year: '1958' } }
    answers['/api/processing-items?limit=50'] = { status: 200, body: { items: [row], next_cursor: null } }
    answers['/api/processing-items/PI-1/import'] = { status: 200, body: { item_id: 'PI-1', work_id: 'W1', title: 'x', created: false } }
    await empty()
    await button('Files for Processing').trigger('click')
    await flushPromises()
    const choice = wrapper!.get('[data-prks-queued-pdfs] li button')
    expect(choice.text()).toBe('The Human Conditionhuman-condition.pdf · Arendt · 1958')
    await choice.trigger('click')
    await flushPromises()
    expect(changes()).toEqual([{ url: '/api/processing-items/PI-1/import', method: 'POST', body: '{"work_id":"W1","revision":4}' }])
    expect(navigate).toHaveBeenCalled()
  })

  describe('without an answer to the change', () => {
    const marked = vi.fn()
    beforeEach(() => {
      marked.mockReset()
      vi.stubGlobal('prksOfflineMarkEntityChanged', marked)
      answers['/api/works/W1/pdf?first=true'] = 'lost'
    })

    it('shows the file that PRKS stored', async () => {
      answers['/api/works/W1'] = { status: 200, body: { id: 'W1', file_path: '/api/assets/A/content?v=1' } }
      await empty()
      await drop(pdf())
      expect(marked).toHaveBeenCalledWith('work', 'W1', { refill: true })
      expect(navigate).toHaveBeenCalledWith('#/works/W1', { replace: true, tabId: 'tab-2' })
      expect(wrapper!.find('[data-prks-pdf-file-error]').exists()).toBe(false)
    })

    it('says to try again when PRKS stored nothing', async () => {
      answers['/api/works/W1'] = { status: 200, body: { id: 'W1', file_path: '' } }
      await empty()
      await drop(pdf())
      expect(wrapper!.get('[data-prks-pdf-file-error]').text()).toBe('PRKS did not answer. Check the connection and try again.')
      expect([marked.mock.calls, navigate.mock.calls]).toEqual([[], []])
    })

    it('says that the change may be stored when PRKS cannot be read', async () => {
      answers['/api/works/W1'] = 'lost'
      await empty()
      await drop(pdf())
      expect(wrapper!.get('[data-prks-pdf-file-error]').text())
        .toBe('PRKS did not answer. The change may be stored. Check the connection, then reload the page.')
      expect(navigate).not.toHaveBeenCalled()
      answers['/api/works/W1/pdf?first=true'] = { status: 409, body: { error: 'refused', code: 'WORK_HAS_FILE' } }
      await drop(pdf())
      expect(marked).toHaveBeenCalledWith('work', 'W1', { refill: true })
    })
  })

  it('waits for the write before it', async () => {
    answers['/api/works/W1/pdf?first=true'] = { status: 200, body: { file_path: '/api/assets/A/content' } }
    let finish: ((answer: Response) => void) | undefined
    installCoordinator(async (url, init) => {
      sent.push({ url, method: init.method ?? 'GET', body: init.body })
      return url.includes('/pdf') ? new Response('{}') : new Promise<Response>((resolve) => { finish = resolve })
    })
    await empty()
    const before = prksCoordinatedMutation('/api/works/W1/annotations', { body: '{}' })
    await drop(pdf())
    expect(changes().map(({ url }) => url)).toEqual(['/api/works/W1/annotations'])
    finish!(new Response('{}'))
    await before
    await flushPromises()
    expect(changes().map(({ url }) => url)).toEqual(['/api/works/W1/annotations', '/api/works/W1/pdf?first=true'])
  })

  it('reports once that the queue gives no answer', async () => {
    const lost = vi.fn()
    vi.stubGlobal('prksOfflineNoteRequestFailure', lost)
    const queue = '/api/processing-items?limit=50'
    answers = { '/api/processing-items/PI-1/import': 'lost', [queue]: 'lost' }
    await empty()
    await button('Files for Processing').trigger('click')
    await flushPromises()
    expect(lost).toHaveBeenCalledTimes(1)
    wrapper!.unmount()
    answers[queue] = { status: 200, body: { items: [processingItemRow({ id: 'PI-1' })], next_cursor: null } }
    await empty()
    await button('Files for Processing').trigger('click')
    await flushPromises()
    await wrapper!.get('[data-prks-queued-pdfs] li button').trigger('click')
    await flushPromises()
    expect(lost).toHaveBeenCalledTimes(2)
  })

  it('keeps the filter of a queue that got short', async () => {
    const rows = Array.from({ length: 7 }, (_, at) => processingItemRow({ id: `PI-${at}`, original_filename: `file-${at}.pdf` }))
    answers['/api/processing-items?limit=50'] = { status: 200, body: { items: rows, next_cursor: null } }
    await empty()
    await button('Files for Processing').trigger('click')
    await flushPromises()
    await wrapper!.get('[data-prks-queued-pdfs] input').setValue('file-0')
    answers['/api/processing-items?limit=50'] = { status: 200, body: { items: rows.slice(0, 6), next_cursor: null } }
    answers['/api/processing-items/PI-0/import'] = { status: 409, body: { error: 'changed', code: 'REVISION_CONFLICT', item: rows[0] } }
    await wrapper!.get('[data-prks-queued-pdfs] li button').trigger('click')
    await flushPromises()
    expect(wrapper!.findAll('[data-prks-queued-pdfs] li')).toHaveLength(1)
    await wrapper!.get('[data-prks-queued-pdfs] input').setValue('')
    expect(wrapper!.findAll('[data-prks-queued-pdfs] li')).toHaveLength(6)
    expect(wrapper!.find('[data-prks-queued-pdfs] input').exists()).toBe(true)
  })

  it('offers no recording as a waiting PDF', async () => {
    const rows = [processingItemRow({ id: 'PI-0', original_filename: 'talk.mp3', media_format: 'mp3' }), processingItemRow({ id: 'PI-1', original_filename: 'paper.pdf' })]
    answers['/api/processing-items?limit=50'] = { status: 200, body: { items: rows, next_cursor: null } }
    await empty()
    await button('Files for Processing').trigger('click')
    await flushPromises()
    expect(wrapper!.findAll('[data-prks-queued-pdfs] li button').map((one) => one.text())).toEqual([expect.stringContaining('paper.pdf')])
  })

  it.each(['dorde', 'djordje', 'Krstić, Đorđe'])('finds a waiting PDF of Đorđe Krstić by "%s"', async (typed) => {
    const authors = ['Đorđe Krstić', 'Ada', 'Ben', 'Cleo', 'Dina', 'Ema', 'Finn']
    const rows = authors.map((author, at) => {
      const row = processingItemRow({ id: `PI-${at}`, original_filename: `file-${at}.pdf` })
      return { ...row, draft: { ...row.draft, author_text: author } }
    })
    answers['/api/processing-items?limit=50'] = { status: 200, body: { items: rows, next_cursor: null } }
    await empty()
    await button('Files for Processing').trigger('click')
    await flushPromises()
    await wrapper!.get('[data-prks-queued-pdfs] input').setValue(typed)
    const found = wrapper!.findAll('[data-prks-queued-pdfs] li')
    expect(found).toHaveLength(1)
    expect(found[0].text()).toContain('Đorđe Krstić')
  })

  it('shows the waiting PDF as it is now after its details changed', async () => {
    const row = processingItemRow({ id: 'PI-1', revision: 1 })
    answers['/api/processing-items?limit=50'] = { status: 200, body: { items: [row], next_cursor: null } }
    await empty()
    await button('Files for Processing').trigger('click')
    await flushPromises()
    const edited = { ...row, revision: 2, draft: { ...row.draft, title: 'Vita Activa' } }
    answers['/api/processing-items?limit=50'] = { status: 200, body: { items: [edited], next_cursor: null } }
    answers['/api/processing-items/PI-1/import'] = { status: 409, body: { error: 'changed', code: 'REVISION_CONFLICT', item: edited } }
    await wrapper!.get('[data-prks-queued-pdfs] li button').trigger('click')
    await flushPromises()
    expect(wrapper!.get('[data-prks-pdf-file-error]').text()).toBe('The details of this PDF changed after the list was shown. Read them again, then choose it.')
    expect(wrapper!.get('[data-prks-queued-pdfs] li button').text()).toContain('Vita Activa')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('waits until PRKS has a Work that was made a moment ago', async () => {
    answers['/api/works/W1/pdf?first=true'] = { status: 200, body: { file_path: '/api/assets/A/content' } }
    let stored = (_known: boolean) => {}
    const asked = vi.fn(() => new Promise<boolean>((resolve) => { stored = resolve }))
    vi.stubGlobal('prksWaitForWorkOnServer', asked)
    await empty()
    await drop(pdf())
    expect([asked.mock.calls, changes()]).toEqual([[['W1']], []])
    stored(false)
    await flushPromises()
    expect(changes()).toEqual([])
    expect(wrapper!.get('[data-prks-pdf-file-error]').text()).toBe('PRKS has not stored this entry yet. Try again in a moment.')
    await drop(pdf())
    stored(true)
    await flushPromises()
    expect(changes()).toHaveLength(1)
    expect(navigate).toHaveBeenCalledOnce()
  })

  it.each([
    ['offline', () => vi.stubGlobal('prksOfflineRuntimeState', () => 'offline'), 'The file can only be changed while PRKS is connected.'],
    ['as a reader', () => { readOnly.value = true }, 'You can read this Library, but not change its files.'],
  ])('says %s why nothing can be added', async (_name, arrange, text) => {
    arrange()
    await empty()
    expect(wrapper!.text()).toContain(text)
    expect(button('Add a PDF')).toBeUndefined()
    await drop(pdf())
    expect(changes()).toEqual([])
  })
})

describe('a PDF that does not show', () => {
  it('asks for the password again after a wrong one, and forgets the right one', async () => {
    const unlock = vi.fn(async (password: string) => password === 'sesame')
    await problem({ kind: 'locked', unlock })
    const field = wrapper!.get<HTMLInputElement>('input[type="password"]')
    await field.setValue('guess')
    await wrapper!.get('form').trigger('submit')
    await flushPromises()
    expect(field.element.value).toBe('guess')
    expect(field.attributes('aria-invalid')).toBe('true')
    expect(document.getElementById(field.attributes('aria-describedby')!)?.textContent).toBe('This password is wrong. Try again.')
    await field.setValue('sesame')
    await wrapper!.get('form').trigger('submit')
    await flushPromises()
    expect(unlock.mock.calls).toEqual([['guess'], ['sesame']])
    expect(field.element.value).toBe('')
    expect(changes()).toEqual([])
  })

  it('repairs a damaged PDF and says how many pages it has', async () => {
    answers['/api/works/W1/pdf/repair'] = { status: 200, body: { pages: 5 } }
    await problem({ kind: 'damaged', file: '/api/assets/A/content' })
    expect(wrapper!.get('a[download]').attributes('href')).toBe('/api/assets/A/content')
    await button('Try to repair it').trigger('click')
    await flushPromises()
    expect(changes()).toEqual([{ url: '/api/works/W1/pdf/repair', method: 'POST', body: '{"file_path":"/api/assets/A/content"}' }])
    expect(wrapper!.text()).toContain('5 pages were recovered.')
    expect(navigate).not.toHaveBeenCalled()
    await button('Show the PDF').trigger('click')
    expect(navigate).toHaveBeenCalled()
  })

  it('replaces only the PDF that did not open', async () => {
    const url = '/api/works/W1/pdf?replaces=%2Fapi%2Fassets%2FA%2Fcontent%3Fv%3D1'
    answers[url] = { status: 409, body: { error: 'x', code: 'ANNOTATION_DOCUMENT_REPLACED' } }
    await problem({ kind: 'damaged', file: '/api/assets/A/content?v=1' })
    const input = wrapper!.get<HTMLInputElement>('input[type="file"]')
    Object.defineProperty(input.element, 'files', { value: [pdf()] })
    await input.trigger('change')
    await flushPromises()
    expect(changes().map((request) => request.url)).toEqual([url])
    expect(wrapper!.get('[data-prks-pdf-file-error]').text()).toBe('The file was changed elsewhere. Reload the page to see it.')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('shows the copy of a repair whose answer was lost', async () => {
    answers['/api/works/W1/pdf/repair'] = 'lost'
    answers['/api/works/W1'] = { status: 200, body: { id: 'W1', file_path: '/api/assets/A/content?v=2' } }
    await problem({ kind: 'damaged', file: '/api/assets/A/content?v=1' })
    await button('Try to repair it').trigger('click')
    await flushPromises()
    expect(navigate).toHaveBeenCalledWith('#/works/W1', { replace: true, tabId: 'tab-2' })
  })

  it('keeps the actions when no page can be read', async () => {
    answers['/api/works/W1/pdf/repair'] = { status: 422, body: { error: 'x', code: 'PDF_NOT_REPAIRABLE' } }
    await problem({ kind: 'damaged', file: '/api/assets/A/content' })
    await button('Try to repair it').trigger('click')
    await flushPromises()
    expect(wrapper!.get('[data-prks-pdf-file-error]').text()).toBe('No page of this PDF can be read. Replace the file.')
    expect(button('Replace the file').attributes('disabled')).toBeUndefined()
  })

  it('leaves a reader the download of a damaged PDF', async () => {
    readOnly.value = true
    await problem({ kind: 'damaged', file: '/api/assets/A/content' })
    expect(button('Try to repair it')).toBeUndefined()
    expect(wrapper!.find('a[download]').exists()).toBe(true)
  })

  it('tries again after any other failure', async () => {
    await problem({ kind: 'failed', file: '/api/assets/A/content' })
    await wrapper!.get('button.prks-btn--primary').trigger('click')
    expect(navigate).toHaveBeenCalledWith('#/works/W1', { replace: true, tabId: 'tab-2' })
  })
})

describe('the notice before a PDF is added', () => {
  it('names the present file only', async () => {
    const finish: ((found: string) => void)[] = []
    vi.stubGlobal('prksInspectPdf', () => new Promise((resolve) => { finish.push(resolve) }))
    wrapper = mount(PrksPdfNotice, { props: { source: pdf() } })
    await wrapper.setProps({ source: pdf() })
    finish[1]('damaged')
    await flushPromises()
    finish[0]('locked')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('This PDF is damaged.')
    await wrapper.setProps({ source: null })
    await nextTick()
    expect(wrapper.find('[data-prks-pdf-notice]').exists()).toBe(false)
  })
})

describe('pages from a library for a file without one', () => {
  const url = '/api/works/W1/iiif-source'
  const typed = 'https://library.example/ms-7/manifest'

  it('adds them from the address, and says why a library sent none', async () => {
    answers[url] = { status: 422, body: { error: 'No', code: 'IIIF_NOT_A_MANIFEST' } }
    await empty()
    await button('Pages from a library').trigger('click')
    const form = wrapper!.get('[data-library-address]')
    await form.get('input').setValue(typed)
    await form.trigger('submit')
    await flushPromises()
    expect(form.text()).toContain('no list of pages')
    expect(navigate).not.toHaveBeenCalled()
    answers[url] = { status: 200, body: { pages: [] } }
    await form.trigger('submit')
    await flushPromises()
    expect(sent.at(-1)).toMatchObject({ url, method: 'PUT', body: JSON.stringify({ url: typed }) })
    expect(navigate).toHaveBeenCalledWith('#/works/W1', { replace: true, tabId: 'tab-2' })
  })

  it.each([
    ['closed', () => button('Pages from a library').trigger('click'), 1],
    ['left with its page', async () => wrapper!.unmount(), 0],
  ])('tells every view about the pages when the form was %s before the answer', async (_name, leave, shownAgain) => {
    const passages = vi.fn()
    vi.stubGlobal('prksPassageSourceChanged', passages)
    vi.stubGlobal('prksContextFromElement', (element: Element | null) => element && ({ tabId: 'tab-2', lastResolvedRoute: { canonicalHash: '#/works/W1' } }))
    let respond = (_response: Response) => {}
    await empty()
    await button('Pages from a library').trigger('click')
    const form = wrapper!.get('[data-library-address]')
    await form.get('input').setValue(typed)
    const later = vi.fn(() => new Promise<Response>((resolve) => { respond = resolve }))
    vi.stubGlobal('fetch', later)
    installCoordinator(later)
    await form.trigger('submit')
    await flushPromises()
    await leave()
    expect(document.querySelector('[data-library-address]')).toBeNull()
    respond(new Response(JSON.stringify({ pages: [] })))
    await flushPromises()
    expect([passages.mock.calls, navigate.mock.calls.length]).toEqual([[['W1']], shownAgain])
  })

  const shown = ['#/works/W1', { replace: true, tabId: 'tab-2' }]
  async function giveWithoutAnswer(): Promise<void> {
    answers[url] = 'lost'
    await empty()
    await button('Pages from a library').trigger('click')
    const form = wrapper!.get('[data-library-address]')
    await form.get('input').setValue(typed)
    await form.trigger('submit')
    await flushPromises()
  }

  it('asks again when the answer was lost, and shows the pages', async () => {
    let asked = 0
    const once = vi.fn(async (_input: RequestInfo | URL) => {
      if (++asked === 1) throw new TypeError('lost')
      return new Response(JSON.stringify({ pages: [] }))
    })
    await empty()
    await button('Pages from a library').trigger('click')
    vi.stubGlobal('fetch', once)
    installCoordinator(once)
    await wrapper!.get('[data-library-address] input').setValue(typed)
    await wrapper!.get('[data-library-address]').trigger('submit')
    await flushPromises()
    expect(asked).toBe(2)
    expect(navigate.mock.calls).toEqual([shown])
  })

  it('keeps the typed address while there is no connection', async () => {
    const follow: ((state: string) => void)[] = []
    vi.stubGlobal('prksOfflineRuntimeSubscribe', (one: (state: string) => void) => { follow.push(one); return () => {} })
    await empty()
    await button('Pages from a library').trigger('click')
    await wrapper!.get('[data-library-address] input').setValue('https://iiif.example/half')
    const connection = async (state: string) => { follow.forEach((tell) => { tell(state) }); await flushPromises() }
    await connection('offline')
    expect(wrapper!.get('[data-library-address]').isVisible()).toBe(false)
    await connection('online')
    expect(wrapper!.get('[data-library-address]').isVisible()).toBe(true)
    expect(wrapper!.get<HTMLInputElement>('[data-library-address] input').element.value).toBe('https://iiif.example/half')
  })

  it('asks again when the connection is back', async () => {
    const follow: ((state: string) => void)[] = []
    vi.stubGlobal('prksOfflineRuntimeSubscribe', (one: (state: string) => void) => { follow.push(one); return () => {} })
    await giveWithoutAnswer()
    expect(navigate).not.toHaveBeenCalled()
    answers[url] = { status: 200, body: { pages: [] } }
    for (const state of ['offline', 'online']) follow.forEach((tell) => { tell(state) })
    await flushPromises()
    expect(navigate.mock.calls).toEqual([shown])
  })

  it('says that the file has other pages, which are not the ones of this address', async () => {
    triedManifests.set('W1', typed)
    answers[url] = { status: 409, body: { error: 'No', code: 'WORK_HAS_FILE' } }
    answers['/api/works/W1'] = { status: 200, body: { pictures: [{ asset_id: 'A' }] } }
    await empty()
    await wrapper!.get('[data-library-address]').trigger('submit')
    await flushPromises()
    expect(navigate).not.toHaveBeenCalled()
    expect(wrapper!.get('[data-library-address]').text()).toContain('has a file already')
    expect(triedManifests.has('W1')).toBe(true)
    triedManifests.delete('W1')
  })

  it('offers the address again when a new file reached the server too late', async () => {
    vi.stubGlobal('prksWaitForWorkOnServer', async () => false)
    expect(await giveNewFilePages('W1', typed)).toBe(false)
    expect(sent).toEqual([])
    await empty()
    expect(wrapper!.get<HTMLInputElement>('[data-library-address] input').element.value).toBe(typed)
    triedManifests.delete('W1')
  })

  it.each([
    'https://reader:secret@iiif.example/one/manifest.json',
    'reader:secret@iiif.example/one/manifest.json',
    'https://viewer.example/?manifest=https%3A%2F%2Freader:secret@iiif.example/one/manifest.json',
  ])('keeps no address with a password: %s', async (secret) => {
    localStorage.clear()
    answers[url] = { status: 400, body: { error: 'No', code: 'IIIF_NOT_AN_ADDRESS' } }
    await empty()
    await button('Pages from a library').trigger('click')
    await wrapper!.get('[data-library-address] input').setValue(secret)
    await wrapper!.get('[data-library-address]').trigger('submit')
    await flushPromises()
    expect(triedManifests.has('W1')).toBe(false)
    expect(JSON.stringify({ ...localStorage })).not.toContain('secret')
    expect(wrapper!.get<HTMLInputElement>('[data-library-address] input').element.value).toBe(secret)
  })

  it('offers the address also after a reload, to the account that typed it', async () => {
    localStorage.clear()
    let account = 'a'
    vi.stubGlobal('prksBrowserScope', { current: () => ({ key: account }), pageEpoch: () => 'E1' })
    triedManifests.set('W1', typed)
    vi.resetModules()
    const { triedManifests: reloaded } = await import('../../pictures/tried-manifests')
    expect(reloaded.get('W1')).toBe(typed)
    account = 'b'
    expect(reloaded.has('W1')).toBe(false)
    account = 'a'
    registerTriedManifests(window)
    const [prefix] = window.prksTriedManifestStoredNames!('a').prefixes
    expect(Object.keys(localStorage).filter((name) => name.startsWith(prefix))).toHaveLength(1)
    reloaded.delete('W1')
    vi.resetModules()
    expect((await import('../../pictures/tried-manifests')).triedManifests.has('W1')).toBe(false)
    triedManifests.delete('W1')
    delete window.prksTriedManifestStoredNames
  })

  it('offers a corrected address again when no answer came and the form was closed', async () => {
    triedManifests.set('W1', 'https://library.example/wrong')
    const lost = vi.fn()
    vi.stubGlobal('prksOfflineNoteRequestFailure', lost)
    answers[url] = 'lost'
    await empty()
    await wrapper!.get('[data-library-address] input').setValue(typed)
    await wrapper!.get('[data-library-address]').trigger('submit')
    await flushPromises()
    expect(lost).toHaveBeenCalledOnce()
    await button('Pages from a library').trigger('click')
    await button('Pages from a library').trigger('click')
    expect(wrapper!.get<HTMLInputElement>('[data-library-address] input').element.value).toBe(typed)
    triedManifests.delete('W1')
  })

  it('offers the address again that the library did not answer to', async () => {
    triedManifests.set('W1', typed)
    await empty()
    expect(wrapper!.get<HTMLInputElement>('[data-library-address] input').element.value).toBe(typed)
    triedManifests.delete('W1')
  })
})
