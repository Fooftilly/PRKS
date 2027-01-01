import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageLeaveGuard } from '../lifecycle/page-leave-guard'
import { SourcePdf } from './sources'
import { processingItemRow } from './processing-items.fixtures'
import type { ProcessingDraftFill } from './processing-items'
import { SameFileInLibrary, createWorkFromPdf, dropPdfUpload, pdfUploadKeys, startPdfUpload } from './works-create'

afterEach(() => { vi.unstubAllGlobals() })

const FILE = new File(['%PDF-1.4'], 'a.pdf', { type: 'application/pdf' })
const DRAFT = { title: 'Tide', target_folder_id: '', roles: [], tags: [] } as unknown as ProcessingDraftFill
const NONE = { items: [], works: [], more_items: false, more_works: false }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** The queue as the server holds it for one item, and what was asked. */
function server(held: { status: 'ready' | 'imported' | 'deleted'; revision?: number } = { status: 'ready' }, duplicates: object = NONE) {
  const asked: string[] = []
  const row = () => processingItemRow({ id: 'I', status: held.status, revision: held.revision ?? 0, draft: held.status === 'ready' ? processingItemRow().draft : null })
  vi.stubGlobal('prksRequest', undefined)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname: path, search } = new URL(String(input instanceof Request ? input.url : input), location.origin)
    const method = init.method ?? 'GET'
    asked.push(`${method} ${path}${search}`)
    if (method === 'DELETE') held.status = 'deleted'
    if (path.endsWith('/import')) return json({ item_id: 'I', work_id: 'W', title: 'Tide', created: true })
    if (method === 'POST' && held.status === 'deleted') {
      held.status = 'ready'
      return json({ error: 'PROCESSING_ITEM_DELETED', code: 'PROCESSING_ITEM_DELETED' }, 410)
    }
    if (method === 'POST') return json({ item: row(), created: true, duplicates }, 201)
    return json(row())
  }))
  return asked
}

it('makes one Work of several pictures, in their order, and holds the page until it is there', async () => {
  const bodies: Record<string, unknown>[] = []
  const held = () => pageLeaveGuard().held().includes('create-work')
  const holds: boolean[] = []
  let sent = 0
  vi.stubGlobal('prksRequest', undefined)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    holds.push(held())
    if (init.method === 'POST' && url === '/api/processing-items') return json({ item: processingItemRow({ id: `I-${++sent}`, revision: 0 }), created: true, duplicates: NONE }, 201)
    if (url.endsWith('/import')) {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return json({ item_id: 'I-1', work_id: 'W', title: 'Letter', created: true })
    }
    return json(processingItemRow({ id: 'I-1', revision: 1 }))
  }))
  const files = ['1.jpg', '2.jpg', '3.jpg'].map((name) => new File(['x'], name, { type: 'image/jpeg' }))
  const keys = (file: File) => pdfUploadKeys(() => `key-${file.name}`)('1', file)
  const numbers: number[] = []
  await expect(createWorkFromPdf(files[0]!, keys(files[0]!), DRAFT, [], null, files.slice(1).map((file) => ({ file, keys: keys(file) })), (number) => { numbers.push(number) }))
    .resolves.toBe('W')
  expect([bodies[0]!.page_items, numbers]).toEqual([[{ id: 'I-2', revision: 0 }, { id: 'I-3', revision: 0 }], [1, 2, 3]])
  expect([new Set(holds), held()]).toEqual([new Set([true]), false])
})

describe('an upload that begins when the PDF is chosen', () => {
  const keysFor = () => {
    let n = 0
    return pdfUploadKeys(() => `key-${++n}`)('1', FILE)
  }

  it('is the upload Create uses, and stays after Create used it', async () => {
    const asked = server()
    const keys = keysFor()
    const early = startPdfUpload(FILE, keys)
    await expect(createWorkFromPdf(FILE, keys, DRAFT)).resolves.toBe('W')
    await expect(early).resolves.toBe('I')
    await dropPdfUpload(keys)
    expect(asked).toEqual([
      'POST /api/processing-items', 'GET /api/processing-items/I', 'PATCH /api/processing-items/I', 'POST /api/processing-items/I/import',
    ])
  })

  it('leaves the queue again when no Create used it', async () => {
    const asked = server()
    const keys = keysFor()
    await startPdfUpload(FILE, keys)
    await dropPdfUpload(keys)
    expect(asked).toEqual(['POST /api/processing-items', 'DELETE /api/processing-items/I?revision=0'])
  })

  it('goes up again when the queue lost it, or when it failed', async () => {
    const held = { status: 'ready' as 'ready' | 'deleted' }
    const asked = server(held)
    const keys = keysFor()
    await startPdfUpload(FILE, keys)
    held.status = 'deleted'
    await expect(createWorkFromPdf(FILE, keys, DRAFT)).resolves.toBe('W')
    expect(keys.current()).toBe('key-2')
    expect(asked.filter(one => one === 'POST /api/processing-items')).toHaveLength(3)

    const failed = keysFor()
    failed.setEarly({ item: Promise.resolve(null), used: false, stopped: false })
    await expect(createWorkFromPdf(FILE, failed, DRAFT)).resolves.toBe('W')
  })

  it('ends a Create that waits when somebody stops it, and goes up again with the next one', async () => {
    const asked = server()
    const keys = keysFor()
    let stop: () => void = () => {}
    const answering = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((_resolve, reject) => {
      stop = () => { reject(new DOMException('stopped', 'AbortError')) }
    })).mockImplementation(answering)
    void startPdfUpload(FILE, keys)
    const create = expect(createWorkFromPdf(FILE, keys, DRAFT)).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => { expect(fetch).toHaveBeenCalled() })
    stop()
    await create
    expect(asked).toEqual([])
    await expect(createWorkFromPdf(FILE, keys, DRAFT)).resolves.toBe('W')
  })

  it('waits for the answer before it leaves the queue', async () => {
    const asked = server()
    const keys = keysFor()
    void startPdfUpload(FILE, keys)
    await dropPdfUpload(keys)
    expect(asked).toEqual(['POST /api/processing-items', 'DELETE /api/processing-items/I?revision=0'])
  })

  it('is left to whoever edited it in the queue', async () => {
    const asked = server({ status: 'ready', revision: 1 })
    const keys = keysFor()
    await startPdfUpload(FILE, keys)
    await expect(createWorkFromPdf(FILE, keys, DRAFT)).resolves.toBe('W')
    expect(keys.current()).toBe('key-2')
    expect(asked.slice(0, 3)).toEqual(['POST /api/processing-items', 'GET /api/processing-items/I', 'POST /api/processing-items'])
    await dropPdfUpload(keys)
    expect(asked.some(one => one.startsWith('DELETE'))).toBe(false)
  })
})

describe('a PDF of an outside source', () => {
  it('is downloaded by the server under the same rules as an upload', async () => {
    const asked = server()
    const pdf = new SourcePdf('archive', 'goody', 'goody.pdf', '', 9)
    const keys = pdfUploadKeys(() => 'key')('1', pdf)
    await expect(createWorkFromPdf(pdf, keys, DRAFT)).resolves.toBe('W')
    expect(asked).toEqual(['POST /api/processing-items/from-source', 'PATCH /api/processing-items/I', 'POST /api/processing-items/I/import'])
    const [, init] = vi.mocked(fetch).mock.calls[0]!
    expect(JSON.parse(String(init!.body))).toEqual({ source: 'archive', id: 'goody', file: 'goody.pdf' })
    expect(new Headers(init!.headers).get('Idempotency-Key')).toBe('key')
  })
  it('stops once when the Library has the file, and the next press goes on', async () => {
    const asked = server({ status: 'ready' }, { ...NONE, works: [{ id: 'W-OLD', title: 'Goody' }] })
    const pdf = new SourcePdf('archive', 'goody', 'goody.pdf', '', 9)
    const keys = pdfUploadKeys(() => 'key')('1', pdf)
    await expect(createWorkFromPdf(pdf, keys, DRAFT)).rejects.toBeInstanceOf(SameFileInLibrary)
    expect(asked).toEqual(['POST /api/processing-items/from-source'])
    await expect(createWorkFromPdf(pdf, keys, DRAFT)).resolves.toBe('W')
    await dropPdfUpload(keys)
    expect(asked.some(one => one.startsWith('DELETE'))).toBe(false)
  })
  it('leaves the queue when the Library has the file and no press follows', async () => {
    const asked = server({ status: 'ready' }, { ...NONE, works: [{ id: 'W-OLD', title: 'Goody' }] })
    const pdf = new SourcePdf('archive', 'goody', 'goody.pdf', '', 9)
    const keys = pdfUploadKeys(() => 'key')('1', pdf)
    await expect(createWorkFromPdf(pdf, keys, DRAFT)).rejects.toBeInstanceOf(SameFileInLibrary)
    await dropPdfUpload(keys)
    expect(asked).toEqual(['POST /api/processing-items/from-source', 'DELETE /api/processing-items/I?revision=0'])
  })

  it('that a person downloaded says where it comes from', async () => {
    server()
    const from = { source: 'vault', id: 'abc.12', version: '', rights: 'public' }
    await createWorkFromPdf(FILE, pdfUploadKeys(() => 'key')('1', FILE), DRAFT, [], from)
    const [, init] = vi.mocked(fetch).mock.calls.at(-1)!
    expect(JSON.parse(String(init!.body))).toMatchObject({ saved_from: from })
  })
})
