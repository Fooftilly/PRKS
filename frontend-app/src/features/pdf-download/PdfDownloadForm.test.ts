import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ModalHost from '../../modal/ModalHost.vue'
import { beginOpening, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import PdfDownloadDialog from './PdfDownloadDialog.vue'
import { openPdfDownload, PDF_DOWNLOAD_ID } from './opening'

const { downloadFile } = vi.hoisted(() => ({ downloadFile: vi.fn() }))
vi.mock('../citations/export', async (original) => ({ ...await original<typeof import('../citations/export')>(), downloadFile }))

const work = {
  title: 'Rising tides', author_text: 'Not this', published_date: null, year: '2019', journal: '', abstract: 'Long text',
  roles: [
    { role_type: 'Author', credit_name: '', first_name: 'Ada', last_name: 'Byron' },
    { role_type: 'Editor', credit_name: 'Not her', first_name: '', last_name: '' },
    { role_type: 'Author', credit_name: 'C. Diaz', first_name: 'Carla', last_name: 'Diaz' },
  ],
  tags: [{ id: 'T-1', name: 'marsh' }],
}
const held = { stale: false, pdf_missing_annotation_ids: [] as string[] }
const HELD = '/api/works/W-1/pdf-materialization'
const answerHeld = (change: object = {}) => { answers[HELD] = () => new Response(JSON.stringify({ ...held, ...change })) }
let asked: string[]
let answers: Record<string, () => Response>
const file = (name: string): Response => new Response('%PDF', { headers: { 'Content-Disposition': `attachment; filename="_.pdf"; filename*=UTF-8''${encodeURIComponent(name)}` } })

beforeEach(() => {
  asked = []
  answers = {
    '/api/works/W-1': () => new Response(JSON.stringify(work)),
    [HELD]: () => new Response(JSON.stringify(held)),
    '/api/works/W-1/pdf-copy': () => file('Марић 2019.pdf'),
    '/api/works/W-1/pdf-original': () => file('Original.pdf'),
  }
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    asked.push(path)
    return answers[path.split('?')[0]!]!()
  }))
  vi.stubGlobal('openModal', (id: string) => { showDialog(id); beginOpening(id) })
  vi.stubGlobal('closeModals', vi.fn())
})
afterEach(() => {
  vi.useRealTimers()
  downloadFile.mockClear()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  resetDialogsForTest()
})

async function open() {
  const app = mount({ components: { ModalHost, PdfDownloadDialog }, template: '<ModalHost><PdfDownloadDialog /></ModalHost>' }, { attachTo: document.body })
  openPdfDownload('W-1')
  await flushPromises()
  const dialog = document.getElementById(PDF_DOWNLOAD_ID)!
  const submit = async () => {
    dialog.querySelector('form')!.requestSubmit()
    await flushPromises()
    await flushPromises()
  }
  return { app, dialog, submit }
}

it('shows what the copy will say and downloads it without the tags', async () => {
  const { app, dialog, submit } = await open()
  const rows = [...dialog.querySelectorAll('dl > div')].map((row) => [...row.children].map((one) => one.textContent))
  expect(rows).toEqual([['Title', 'Rising tides'], ['Authors', 'Ada Byron; C. Diaz'], ['Date', '2019'], ['Abstract', 'Included']])
  expect(dialog.textContent).not.toContain('Some highlights')
  await submit()
  expect(asked).toEqual(['/api/works/W-1', HELD, '/api/works/W-1', HELD, '/api/works/W-1/pdf-copy'])
  expect(downloadFile).toHaveBeenCalledWith('Марић 2019.pdf', expect.anything(), 'application/pdf')
  expect(window.closeModals).toHaveBeenCalled()
  app.unmount()
})

it('writes the tags only when they are chosen', async () => {
  const { app, dialog, submit } = await open()
  dialog.querySelector<HTMLInputElement>('[data-pdf-download-tags]')!.click()
  await submit()
  expect(asked.at(-1)).toBe('/api/works/W-1/pdf-copy?tags=include')
  app.unmount()
})

it('says why there is no copy of a signed file and offers the original', async () => {
  answers['/api/works/W-1/pdf-copy'] = () => new Response(JSON.stringify({ error: 'x', code: 'PDF_COPY_SIGNED' }), { status: 409 })
  const { app, dialog, submit } = await open()
  await submit()
  expect(downloadFile).not.toHaveBeenCalled()
  expect(dialog.textContent).toContain('This PDF is signed.')
  expect(dialog.querySelector('button[type=submit]')!.textContent).toContain('Download the original file')
  await submit()
  expect(asked.at(-1)).toBe('/api/works/W-1/pdf-original')
  expect(downloadFile).toHaveBeenCalledWith('Original.pdf', expect.anything(), 'application/pdf')
  app.unmount()
})

it('waits for highlights that the file does not hold yet', async () => {
  vi.useFakeTimers()
  answerHeld({ stale: true })
  const { app, dialog } = await open()
  expect(dialog.textContent).toContain('Some highlights')
  answerHeld()
  await vi.advanceTimersByTimeAsync(3000)
  expect(dialog.textContent).not.toContain('Some highlights')
  await vi.advanceTimersByTimeAsync(10000)
  expect(asked).toHaveLength(4)
  app.unmount()
})

it.each([{ stale: true }, { pdf_missing_annotation_ids: ['AN-1'] }])('leaves out highlights that the file does not hold only after the user has read so: %o', async (change) => {
  const { app, dialog, submit } = await open()
  answerHeld(change)
  await submit()
  expect(downloadFile).not.toHaveBeenCalled()
  expect(dialog.textContent).toContain('Some highlights')
  expect(dialog.querySelector('button[type=submit]')!.textContent).toContain('Download without them')
  await submit()
  expect(downloadFile).toHaveBeenCalledTimes(1)
  app.unmount()
})

it('says so while a highlight waits in this browser', async () => {
  const waiting = { operation: 'CREATE_PDF_ANNOTATION', entity_id: 'W-1', status: 'queued' }
  let queue = [{ ...waiting, entity_id: 'W-2' }, { ...waiting, status: 'acknowledged' }]
  vi.stubGlobal('prksDurableOperationsOrNone', async () => queue)
  const { app, dialog, submit } = await open()
  expect(dialog.textContent).not.toContain('Some highlights')
  queue = [waiting]
  await submit()
  expect(downloadFile).not.toHaveBeenCalled()
  expect(dialog.textContent).toContain('Some highlights')
  app.unmount()
})

it('needs a connection and tries again', async () => {
  answers['/api/works/W-1'] = () => { throw new TypeError('Failed to fetch') }
  const { app, dialog } = await open()
  expect(dialog.textContent).toContain('needs a connection')
  expect(dialog.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true)
  answers['/api/works/W-1'] = () => new Response(JSON.stringify(work))
  dialog.querySelector<HTMLButtonElement>('button[type=button].prks-btn:not([type=submit])')!.click()
  await flushPromises()
  expect(dialog.textContent).toContain('Rising tides')
  app.unmount()
})
