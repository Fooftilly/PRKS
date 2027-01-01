import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installCoordinator, removeCoordinator } from '../../../api/coordinator.fixtures'
import { processingItemRow } from '../../../api/processing-items.fixtures'
import { readOnly } from '../../library-role/role'
import WorkPdfEmpty from './WorkPdfEmpty.vue'

const VAULT = vi.hoisted(() => ({
  id: 'vault', name: 'Paper Vault', nameInText: 'Paper Vault', hosts: ['vault.example'], addresses: [{ path: 'id/([^/]+)', id: '{1}', query: '' }],
  written: [], pattern: '[a-z.0-9]+', page: 'https://vault.example/id/{id}', otherPages: [], saving: 'by_hand', hasParts: false, keepsDocType: false, player: null,
}))
vi.mock('../../../domain/generated/sources', async (original) => ({
  SOURCES: [...(await original<typeof import('../../../domain/generated/sources')>()).SOURCES, VAULT],
}))

const ITEM = {
  source: 'archive', id: 'goody', url: 'https://archive.org/details/goody', medium: 'book', fields: { title: 'Goody Two-Shoes' }, rights: 'public',
  version: '', pages: 9, parts: [], pdfs: [{ name: 'goody.pdf', title: '', size: 12 * 1024 * 1024 }], saving: 'automatic', why_not: '', playable: true,
  picture_url: '', picture: null,
}
const TAKE = '/api/processing-items/from-source'
const IMPORT = '/api/processing-items/I/import'
const DROP = '/api/processing-items/I?revision=0'
const NONE = { items: [], works: [], more_items: false, more_works: false }
const uploaded = (duplicates = NONE) => ({ status: 201, body: { item: processingItemRow({ id: 'I', revision: 0 }), created: true, duplicates } })
let answers: Record<string, { status: number; body: unknown }>
let sent: { url: string; body: unknown; key: string | null }[]
const navigate = vi.fn()
let wrapper: VueWrapper

beforeEach(() => {
  sent = []
  readOnly.value = false
  answers = { '/api/sources/describe': { status: 200, body: ITEM }, [TAKE]: uploaded(), [IMPORT]: { status: 200, body: {} } }
  const answered = vi.fn(async (url: string, init: RequestInit = {}) => {
    sent.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body, key: new Headers(init.headers).get('Idempotency-Key') })
    const answer = answers[url] ?? { status: 404, body: { error: 'missing' } }
    return new Response(JSON.stringify(answer.body), { status: answer.status })
  })
  vi.stubGlobal('fetch', answered)
  installCoordinator(answered)
  vi.stubGlobal('prksNavigate', navigate)
  vi.stubGlobal('prksContextFromElement', () => ({ tabId: 'tab-2', lastResolvedRoute: { canonicalHash: '#/works/W1' } }))
})
afterEach(() => {
  wrapper.unmount()
  navigate.mockReset()
  removeCoordinator()
  vi.unstubAllGlobals()
})

async function show(webPage: string): Promise<void> {
  wrapper = mount(WorkPdfEmpty, { props: { workId: 'W1', paper: '', webPage }, attachTo: document.body })
  await flushPromises()
}
async function press(selector: string): Promise<void> {
  await wrapper.get(selector).trigger('click')
  await flushPromises()
}
const to = (url: string) => sent.filter((one) => one.url === url)

describe('a copy of an outside source for a Work without a PDF', () => {
  it('shows size and rights first, and gives the PDF to this Work', async () => {
    await show('https://archive.org/details/goody')
    expect(sent).toEqual([])
    await press('[data-prks-save-copy-open]')
    expect(wrapper.get('[data-prks-save-copy]').text()).toContain('Goody Two-Shoes · Public domain')
    expect(wrapper.get('[data-prks-save-copy-now]').text()).toBe('Save the PDF (12 MB)')
    expect(to(TAKE)).toEqual([])
    await press('[data-prks-save-copy-now]')
    expect(to(TAKE)[0]!.body).toEqual({ source: 'archive', id: 'goody', file: 'goody.pdf' })
    expect(to(IMPORT)[0]!.body).toEqual({ work_id: 'W1', revision: 0 })
    expect(navigate).toHaveBeenCalledWith('#/works/W1', { replace: true, tabId: 'tab-2' })
  })

  it('says why a download failed, and the next press repeats it under the same key', async () => {
    answers[TAKE] = { status: 502, body: { error: 'SOURCE_UNAVAILABLE', code: 'SOURCE_UNAVAILABLE' } }
    await show('https://archive.org/details/goody')
    await press('[data-prks-save-copy-open]')
    await press('[data-prks-save-copy-now]')
    expect(wrapper.get('[data-prks-save-copy-error]').text()).toBe('The PDF did not come from the Internet Archive. Try again.')
    expect(navigate).not.toHaveBeenCalled()
    answers[TAKE] = uploaded()
    await press('[data-prks-save-copy-now]')
    const [first, second] = to(TAKE)
    expect(first!.key).toBeTruthy()
    expect(second!.key).toBe(first!.key)
    expect(navigate).toHaveBeenCalledOnce()
  })

  it('stops once when the Library has the same PDF', async () => {
    answers[TAKE] = uploaded({ ...NONE, works: [{ id: 'W2', title: 'Old book' }] } as unknown as typeof NONE)
    await show('https://archive.org/details/goody')
    await press('[data-prks-save-copy-open]')
    await press('[data-prks-save-copy-now]')
    expect(wrapper.get('[data-prks-save-copy-error]').text()).toContain('“Old book”')
    expect(to(IMPORT)).toEqual([])
    await press('[data-prks-save-copy-now]')
    expect(to(IMPORT)).toHaveLength(1)
  })

  it('repeats the same import when no answer came', async () => {
    await show('https://archive.org/details/goody')
    await press('[data-prks-save-copy-open]')
    answers[IMPORT] = { status: 500, body: { error: 'lost' } }
    await press('[data-prks-save-copy-now]')
    // PRKS had stored the PDF: the item is imported, and the Library has the file.
    const stored = uploaded({ ...NONE, works: [{ id: 'W1', title: 'Goody' }] } as unknown as typeof NONE)
    stored.body.item = processingItemRow({ id: 'I', revision: 1, status: 'imported', imported_work_id: 'W1' })
    answers[TAKE] = stored
    answers[IMPORT] = { status: 200, body: {} }
    await press('[data-prks-save-copy-now]')
    expect(to(IMPORT).map((one) => one.body)).toEqual([{ work_id: 'W1', revision: 0 }, { work_id: 'W1', revision: 0 }])
    expect(navigate).toHaveBeenCalledOnce()
  })

  it.each([
    ['the box closes', () => press('[data-prks-save-copy-open]')],
    ['the page is left', async () => { wrapper.unmount(); await flushPromises() }],
  ])('takes the same PDF back when %s', async (_name, leave) => {
    answers[TAKE] = uploaded({ ...NONE, works: [{ id: 'W2', title: 'Old book' }] } as unknown as typeof NONE)
    await show('https://archive.org/details/goody')
    await press('[data-prks-save-copy-open]')
    await press('[data-prks-save-copy-now]')
    expect(to(DROP)).toEqual([])
    await leave()
    expect(to(DROP)).toHaveLength(1)
  })

  it('takes the same PDF back when the page was left during the download', async () => {
    answers[TAKE] = uploaded({ ...NONE, works: [{ id: 'W2', title: 'Old book' }] } as unknown as typeof NONE)
    await show('https://archive.org/details/goody')
    await press('[data-prks-save-copy-open]')
    void wrapper.get('[data-prks-save-copy-now]').trigger('click')
    wrapper.unmount()
    await flushPromises()
    expect(to(DROP)).toHaveLength(1)
    expect(to(IMPORT)).toEqual([])
  })

  it('sends another key after the PDF was taken back', async () => {
    answers[TAKE] = uploaded({ ...NONE, works: [{ id: 'W2', title: 'Old book' }] } as unknown as typeof NONE)
    await show('https://archive.org/details/goody')
    await press('[data-prks-save-copy-open]')
    await press('[data-prks-save-copy-now]')
    await press('[data-prks-save-copy-open]')
    await press('[data-prks-save-copy-open]')
    await press('[data-prks-save-copy-now]')
    expect(to(TAKE)[1]!.key).not.toBe(to(TAKE)[0]!.key)
  })

  it('takes a PDF that a person downloaded, with its source', async () => {
    answers['/api/sources/describe'] = { status: 200, body: { ...ITEM, source: 'vault', id: 'abc.12', url: 'https://vault.example/id/abc.12', pdfs: [], saving: 'by_hand', why_not: 'not_by_program' } }
    answers['/api/processing-items'] = uploaded()
    await show('https://vault.example/id/abc.12')
    await press('[data-prks-save-copy-open]')
    expect(wrapper.text()).toContain('No program may download this PDF from Paper Vault')
    expect(wrapper.find('[data-prks-save-copy-now]').exists()).toBe(false)
    for (const other of [new File(['ID3'], 'a.mp3', { type: 'audio/mpeg' }), new File(['x'], 'a.jpg', { type: 'image/jpeg' })]) {
      await wrapper.trigger('drop', { dataTransfer: { files: [other], types: ['Files'] } })
      await flushPromises()
      expect(to('/api/processing-items')).toEqual([])
      expect(wrapper.get('[data-prks-save-copy-error]').text()).toContain('This is not a PDF')
    }
    await wrapper.trigger('drop', { dataTransfer: { files: [new File(['%PDF-1.7'], 'a.pdf', { type: 'application/pdf' })], types: ['Files'] } })
    await flushPromises()
    expect(to(IMPORT)[0]!.body).toEqual({ work_id: 'W1', revision: 0, saved_from: { source: 'vault', id: 'abc.12', version: '', rights: 'public' } })
  })

  it('shows a large PDF on its way, and says when the user stopped it', async () => {
    answers['/api/sources/describe'] = { status: 200, body: { ...ITEM, source: 'vault', id: 'abc.12', url: 'https://vault.example/id/abc.12', pdfs: [], saving: 'by_hand', why_not: 'not_by_program' } }
    await show('https://vault.example/id/abc.12')
    await press('[data-prks-save-copy-open]')
    // The reason of Node's own controller is no DOMException of the test page.
    vi.stubGlobal('AbortController', class extends AbortController {
      override abort(): void { super.abort(new DOMException('stopped', 'AbortError')) }
    })
    const answered = fetch
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => (url.startsWith('/api/storage-space')
      ? new Promise((_resolve, reject) => { init.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError'))) })
      : answered(url, init)))
    await wrapper.trigger('drop', { dataTransfer: { files: [new File([new Uint8Array(17 * 1024 * 1024)], 'mine.pdf', { type: 'application/pdf' })], types: ['Files'] } })
    await flushPromises()
    const row = wrapper.get('[data-large-upload]')
    expect(row.text()).toContain('mine.pdf')
    await row.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-large-upload]').exists()).toBe(false)
    expect(wrapper.get('[data-prks-save-copy-error]').text()).toBe('The upload was stopped. The entry is unchanged.')
  })

  it.each([
    [404, 'no public item of the Internet Archive'], [502, 'No answer from the Internet Archive'], [503, 'PRKS must wait'],
  ])('says what a %i answer means', async (status, said) => {
    answers['/api/sources/describe'] = { status, body: { error: 'x' } }
    await show('https://archive.org/details/goody')
    await press('[data-prks-save-copy-open]')
    expect(wrapper.get('[data-prks-save-copy]').text()).toContain(said)
  })

  it('is not offered for another address, or to a Reader', async () => {
    await show('https://example.org/paper')
    expect(wrapper.find('[data-prks-save-copy]').exists()).toBe(false)
    wrapper.unmount()
    readOnly.value = true
    await show('https://archive.org/details/goody')
    expect(wrapper.find('[data-prks-save-copy]').exists()).toBe(false)
  })
})
