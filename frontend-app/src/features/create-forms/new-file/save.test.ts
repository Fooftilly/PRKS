import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkFromPdf, PdfCreatedWithOtherDetails, pdfUploadKeys, SameFileInLibrary, type PdfDrafted, type PdfUploadKeys } from '../../../api/works-create'

afterEach(() => {
  vi.unstubAllGlobals()
})
import {
  BAD_DATE,
  BAD_VIDEO_URL,
  ENRICHMENT_NOT_ADDED,
  NOTHING_SAVED,
  PDF_CREATED_WITH_OTHER_DETAILS,
  PDF_KEPT,
  PDF_UNCONFIRMED,
  PEOPLE_STILL_SAVING,
  PERSON_GONE,
  PERSON_NOT_ADDED,
  PERSON_NOT_PICKED,
  SOURCE_MISSING,
  TAGS_STILL_SAVING,
  saveNewFile,
  validateDraft,
  type NewFileDraft,
  type NewFileSaveDeps,
} from './save'
import { PrksApiError } from '../../../api/http'
import { message } from '../../undo/undo'
import { SourcePdf } from '../../../api/sources'
import { FOLDER_GONE, FOLDER_NOT_PICKED } from './folder'

function draft(overrides: Partial<NewFileDraft> = {}): NewFileDraft {
  return {
    kind: 'pdf',
    pdf: new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' }),
    furtherPages: [],
    savedFrom: null,
    pdfMissing: false,
    player: null,
    manifest: '',
    title: 'Paper',
    status: 'Not Started',
    docType: 'article',
    abstract: '',
    year: '',
    folderId: '',
    folderCommitted: true,
    personSearch: '',
    videoUrl: '',
    videoChannel: '',
    videoPublished: '',
    playlistId: '',
    playlistSearch: '',
    pdfSourceUrl: '',
    pdfPublished: '',
    thumbPage: '',
    privateNotes: '',
    publisher: '',
    location: '',
    edition: '',
    journal: '',
    volume: '',
    issue: '',
    pages: '',
    isbn: '',
    doi: '',
    copyPlace: '',
    borrowedUntil: '',
    roles: [],
    tags: [],
    ...overrides,
  }
}

interface Recorder {
  deps: NewFileSaveDeps
  open: { value: boolean }
  busy: boolean[]
  errors: Array<[string, string]>
  focused: string[]
  status: string[]
  peopleErrors: string[]
  requests: Array<{ method: string; url: string; key: string | null; body: Record<string, unknown> | null }>
  opened: string[]
  durable: Array<{ fields: Record<string, unknown>; tags: unknown[]; people: unknown[] }>
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

type Answer = (method: string, url: string) => Promise<Response> | null

const DRAFT_TEXT = ['abstract', 'author_text', 'doc_type', 'doi', 'edition', 'isbn', 'issue', 'journal', 'location',
  'pages', 'private_notes', 'published_date', 'publisher', 'source_url', 'status_draft', 'target_folder_id', 'title',
  'volume', 'year']

function queueItem(id: string, status: 'ready' | 'imported' | 'deleted', revision: number, workId: string | null = null) {
  const draft = status === 'ready'
    ? { ...Object.fromEntries(DRAFT_TEXT.map((key) => [key, ''])), status_draft: 'Not Started', thumb_page: null, roles: [], tags: [] }
    : null
  return {
    id, original_filename: 'paper.pdf', sha256: '0'.repeat(64), byte_size: 4, revision, status,
    created_at: '2026-12-06T00:00:00Z', updated_at: '2026-12-06T00:00:00Z',
    imported_at: status === 'imported' ? '2026-12-06T00:00:00Z' : null, imported_work_id: workId,
    deleted_at: status === 'deleted' ? '2026-12-06T00:00:00Z' : null, draft,
  }
}

/** What a form's import records of its choices, as the server keeps it; null for a queue import. */
function choiceOf(body: Record<string, unknown> | null | undefined): string | null {
  if (typeof body?.revision !== 'number') return null
  const sorted = (ids: unknown) => [...((ids as string[] | undefined) ?? [])].sort()
  return JSON.stringify([body.revision, body.target_folder_id ?? null, sorted(body.person_ids), sorted(body.tag_ids)])
}

/**
 * Files for Processing as the server answers it: an upload key names one
 * item, a draft write needs its revision, an import answers the same Work
 * again. `override` answers a call first (null: the queue answers).
 */
function fakeQueue(r: Pick<Recorder, 'requests'>, override: Answer = () => null) {
  const items = new Map<string, {
    id: string; revision: number; status: 'ready' | 'imported' | 'deleted'; work: string | null; choice?: string | null
  }>()
  let next = 1
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET'
    const key = new Headers(init.headers).get('Idempotency-Key')
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
    r.requests.push({ method, url, key, body })
    const answered = override(method, url)
    if (answered) return answered
    if (method === 'POST' && url === '/api/processing-items') {
      const held = items.get(key ?? '') ?? { id: `PI-${next++}`, revision: 1, status: 'ready' as const, work: null }
      if (held.status === 'deleted') {
        return Promise.resolve(json(409, { error: 'PROCESSING_ITEM_DELETED', code: 'PROCESSING_ITEM_DELETED',
          item: queueItem(held.id, 'deleted', held.revision) }))
      }
      const created = !items.has(key ?? '')
      items.set(key ?? '', held)
      return Promise.resolve(json(created ? 201 : 200, {
        item: queueItem(held.id, held.status, held.revision, held.work), created, duplicates: { items: [], works: [] },
      }))
    }
    const held = [...items.values()].find((one) => url.startsWith(`/api/processing-items/${one.id}`))
    if (!held) return Promise.resolve(json(404, { error: 'ENTITY_NOT_FOUND', code: 'ENTITY_NOT_FOUND' }))
    if (method === 'PATCH') {
      if (held.status === 'imported') {
        return Promise.resolve(json(409, { error: 'PROCESSING_ITEM_IMPORTED', code: 'PROCESSING_ITEM_IMPORTED', item: queueItem(held.id, held.status, held.revision, held.work) }))
      }
      if (body?.revision !== held.revision) {
        return Promise.resolve(json(409, { error: 'REVISION_CONFLICT', code: 'REVISION_CONFLICT', item: queueItem(held.id, held.status, held.revision, held.work) }))
      }
      held.revision += 1
      return Promise.resolve(json(200, queueItem(held.id, 'ready', held.revision)))
    }
    const imported = held.status === 'imported'
    if (typeof body?.revision === 'number' && (body.revision + Number(imported) !== held.revision ||
        (imported && (held.choice ?? null) !== choiceOf(body)))) {
      return Promise.resolve(json(409, { error: 'REVISION_CONFLICT', code: 'REVISION_CONFLICT', item: queueItem(held.id, held.status, held.revision, held.work) }))
    }
    if (!imported) {
      held.status = 'imported'
      held.revision += 1
      held.choice = choiceOf(body)
    }
    held.work ??= `W-${held.id}`
    return Promise.resolve(json(imported ? 200 : 201, { item_id: held.id, work_id: held.work, title: 'Tide', created: !imported }))
  })
  return items
}

/** One opening's upload key, as NewFileForm holds it. */
function keysOf(): PdfUploadKeys {
  let key = 'key-1'
  let done: PdfDrafted | null = null
  return {
    current: () => key,
    renew: () => {
      key = 'key-2'
      done = null
      return key
    },
    drafted: () => done,
    markDrafted: (drafted) => {
      done = drafted
    },
    early: () => null,
    firstCopy: () => true,
    setEarly: () => {},
  }
}

function recorder(overrides: Partial<NewFileSaveDeps> = {}, input: NewFileDraft = draft()): Recorder {
  const r: Omit<Recorder, 'deps'> = {
    open: { value: true },
    busy: [],
    errors: [],
    focused: [],
    status: [],
    peopleErrors: [],
    requests: [],
    opened: [],
    durable: [],
  }
  let inFlight: string | null = null
  const keys = keysOf()
  const deps: NewFileSaveDeps = {
    opening: '3',
    stillOpening: () => r.open.value,
    inFlight: () => inFlight,
    setInFlight: (opening) => {
      inFlight = opening
    },
    setBusy: (busy) => r.busy.push(busy),
    pendingPerson: () => null,
    pendingQuickCreates: () => [],
    readDraft: () => input,
    clearErrors: () => {},
    setFieldError: (field, message) => r.errors.push([field, message]),
    focusField: (field) => r.focused.push(field),
    setPeopleError: (message) => r.peopleErrors.push(message),
    setStatus: (message) => r.status.push(message),
    parseDate: (raw) => (/^\d\d\/\d\d\/\d{4}$/.test(raw) ? `${raw.slice(6)}-${raw.slice(3, 5)}-${raw.slice(0, 2)}` : ''),
    videoMeta: async () => ({ title: 'Lecture', author: 'Channel', seconds: null, picture_url: 'https://i.ytimg.com/t.jpg', picture: null }),
    today: () => '2026-11-17',
    createDurably: async (fields, tags, people) => {
      r.durable.push({ fields: fields as unknown as Record<string, unknown>, tags, people })
      return { create: { entity_id: 'W-VIDEO' } }
    },
    offlineRefused: () => false,
    waitForPeople: async () => true,
    waitForTags: async () => true,
    addLibraryPages: async () => true,
    uploadKeys: () => keys,
    createPdfWork: createWorkFromPdf,
    showSameFile: () => {},
    markCreated: () => {},
    failureText: (text) => `${text} Nothing was saved.`,
    closeAndOpen: (id) => r.opened.push(id),
    ...overrides,
  }
  fakeQueue(r)
  return { ...r, deps }
}

describe('validateDraft', () => {
  const rules = { parseDate: () => '' }

  it('asks for the source before anything else', () => {
    const empty = { folderCommitted: false, title: '' }
    expect(validateDraft(draft({ ...empty, kind: null, pdf: null }), rules)).toEqual([['file', SOURCE_MISSING()]])
    expect(validateDraft(draft({ ...empty, pdf: null }), rules)).toEqual([['file', SOURCE_MISSING()]])
  })

  it('needs a picked Folder, a picked person and readable dates, in reading order', () => {
    const errors = validateDraft(
      draft({ folderCommitted: false, personSearch: 'Typed Name', pdfPublished: '2020' }),
      rules,
    )
    expect(errors).toEqual([
      ['folder', FOLDER_NOT_PICKED()],
      ['people', PERSON_NOT_PICKED()],
      ['date', BAD_DATE()],
    ])
  })

  it('treats a blank People search as nothing typed', () => {
    expect(validateDraft(draft({ personSearch: '   ' }), rules)).toEqual([])
    expect(validateDraft(draft({ playlistSearch: 'Lectures' }), rules)).toEqual([])
    const video = { kind: 'video' as const, videoUrl: 'https://www.youtube.com/watch?v=abc', playlistSearch: 'Lectures' }
    expect(validateDraft(draft(video), rules).map(([field]) => field)).toEqual(['playlist'])
    expect(validateDraft(draft({ ...video, playlistId: 'PL1' }), rules)).toEqual([])
  })

  it('needs a title and a readable date for a file without a PDF', () => {
    expect(validateDraft(draft({ kind: 'reference', pdf: null, title: ' ', pdfPublished: 'bad' }), rules).map(([field]) => field)).toEqual(['title', 'date'])
  })

  it('needs the address of a video and ignores the PDF fields', () => {
    const errors = validateDraft(
      draft({ kind: 'video', pdf: null, videoUrl: 'https://example.com', pdfPublished: 'bad', videoPublished: 'bad' }),
      rules,
    )
    expect(errors).toEqual([
      ['videoUrl', BAD_VIDEO_URL()],
      ['videoDate', BAD_DATE()],
    ])
  })
})

describe('saveNewFile', () => {
  it('writes a quick-created Tag into the draft only once its creation reached the server', async () => {
    const input = draft({ tags: [{ id: 'T-NEW', name: 'racetag' }] })
    let release: (ready: boolean) => void = () => {}
    const waited: string[][] = []
    const r = recorder(
      {
        waitForTags: (ids) => {
          waited.push(ids)
          return new Promise<boolean>((resolve) => {
            release = resolve
          })
        },
      },
      input,
    )
    const saving = saveNewFile(r.deps)
    await vi.waitFor(() => expect(waited).toEqual([['T-NEW']]))
    expect(r.requests).toEqual([])
    release(true)
    await saving
    expect(r.requests.find((req) => req.method === 'PATCH')?.body?.tags).toEqual([{ id: 'T-NEW' }])
    expect(r.opened).toEqual(['W-PI-1'])
  })

  it('creates nothing while a Tag is still on its way to the server', async () => {
    const r = recorder({ waitForTags: async () => false }, draft({ tags: [{ id: 'T-NEW', name: 'racetag' }] }))
    await saveNewFile(r.deps)
    expect(r.status.at(-1)).toBe(TAGS_STILL_SAVING())
    expect(r.requests).toEqual([])
  })

  it('does not wait for Tags when the Work has none', async () => {
    const waited: string[][] = []
    const r = recorder({ waitForTags: async (ids) => (waited.push(ids), true) }, draft({ tags: [] }))
    await saveNewFile(r.deps)
    expect(waited).toEqual([])
  })

  it('uploads the PDF, writes the whole draft, imports it, then opens the Work', async () => {
    const input = draft({
      roles: [{ person_id: 'P1', role_type: 'Editor', credit_name: 'A. N.' }],
      tags: [{ id: 'T1', name: 'alpha' }],
      pdfPublished: '01/02/2003',
      thumbPage: '3',
      doi: ' 10.1/x ',
      folderId: 'F-1',
    })
    const marked: Array<{ people: boolean }> = []
    const r = recorder({ markCreated: (changes) => marked.push(changes) }, input)
    await saveNewFile(r.deps)
    expect(r.requests.map((req) => `${req.method} ${req.url}`)).toEqual([
      'POST /api/processing-items',
      'PATCH /api/processing-items/PI-1',
      'POST /api/processing-items/PI-1/import',
    ])
    expect(r.requests[0].key).toBe('key-1')
    const body = r.requests[1].body ?? {}
    expect(body.revision).toBe(1)
    expect(body.title).toBe('Paper')
    expect(body.roles).toEqual([{ person_id: 'P1', role_type: 'Editor', credit_name: 'A. N.' }])
    expect(body.tags).toEqual([{ id: 'T1' }])
    expect(body.published_date).toBe('2003-02-01')
    expect(body.thumb_page).toBe(3)
    expect(body.doi).toBe(' 10.1/x ')
    expect(body.target_folder_id).toBe('F-1')
    expect(body.author_text).toBe('')
    expect(r.requests[2].body).toEqual({ revision: 2, target_folder_id: 'F-1', person_ids: ['P1'], tag_ids: ['T1'], new_people: [] })
    expect(marked).toEqual([{ people: true }])
    expect(r.opened).toEqual(['W-PI-1'])
    expect(r.busy).toEqual([true, false])
  })

  it('sends a person typed into the form with the import, and waits only for the others', async () => {
    const waited: string[][] = []
    const nora = { id: 'P-new', first_name: 'Nora', last_name: 'Novel' }
    const r = recorder({ waitForPeople: async (ids) => (waited.push(ids), true) }, draft({
      roles: [
        { person_id: 'P-new', role_type: 'Author', credit_name: '', new_person: nora },
        { person_id: 'P1', role_type: 'Editor', credit_name: '' },
        { person_id: 'P-new', role_type: 'Translator', credit_name: 'N. N.', new_person: nora },
      ],
    }))
    await saveNewFile(r.deps)
    expect(waited).toEqual([['P1']])
    expect(r.requests[1].body?.roles).toEqual([{ person_id: 'P1', role_type: 'Editor', credit_name: '' }])
    expect(r.requests[2].body).toMatchObject({
      person_ids: ['P1'],
      new_people: [{
        first_name: 'Nora',
        last_name: 'Novel',
        credits: [
          { position: 0, role_type: 'Author', credit_name: '' },
          { position: 2, role_type: 'Translator', credit_name: 'N. N.' },
        ],
      }],
    })
    expect(r.opened).toEqual(['W-PI-1'])
  })

  it('creates a video together with a person typed into the form', async () => {
    const nora = { id: 'P-new', first_name: 'Nora', last_name: 'Novel' }
    const r = recorder({}, draft({
      kind: 'video', pdf: null, videoUrl: 'https://www.youtube.com/watch?v=abc',
      roles: [{ person_id: 'P-new', role_type: 'Author', credit_name: '', new_person: nora }],
    }))
    await saveNewFile(r.deps)
    expect(r.durable[0].fields.roles).toEqual([{ person_id: 'P-new', role_type: 'Author', credit_name: '' }])
    expect(r.durable[0].people).toEqual([nora])
  })

  it('creates nothing while a person is still on its way to the server', async () => {
    const r = recorder({ waitForPeople: async () => false }, draft({ roles: [{ person_id: 'P1', role_type: 'Author', credit_name: '' }] }))
    await saveNewFile(r.deps)
    expect(r.status.at(-1)).toBe(PEOPLE_STILL_SAVING())
    expect(r.requests).toEqual([])
  })

  it('stops on validation and focuses the first invalid field', async () => {
    const r = recorder({}, draft({ folderCommitted: false, personSearch: 'Typed' }))
    await saveNewFile(r.deps)
    expect(r.errors.map(([field]) => field)).toEqual(['folder', 'people'])
    expect(r.focused).toEqual(['folder'])
    expect(r.requests).toHaveLength(0)
    expect(r.busy).toEqual([])
  })

  it('creates a video durably with its tags and the accessed date', async () => {
    const r = recorder(
      {},
      draft({
        kind: 'video',
        pdf: null,
        docType: 'lecture',
        videoUrl: 'https://www.youtube.com/watch?v=abc',
        playlistId: 'PL1',
        tags: [{ id: 'T2', name: 'beta' }],
        roles: [{ person_id: 'P2', role_type: '', credit_name: '' }],
      }),
    )
    await saveNewFile(r.deps)
    expect(r.requests).toHaveLength(0)
    expect(r.durable).toHaveLength(1)
    const fields = r.durable[0].fields
    expect(fields.doc_type).toBe('lecture')
    expect(fields.author_text).toBe('Channel')
    expect(fields.thumb_url).toBe('https://i.ytimg.com/t.jpg')
    expect(fields.urldate).toBe('2026-11-17')
    expect(fields.playlist_id).toBe('PL1')
    expect(fields.roles).toEqual([{ person_id: 'P2', role_type: 'Author', credit_name: '' }])
    expect(r.durable[0].tags).toEqual([{ id: 'T2', name: 'beta' }])
    expect(r.opened).toEqual(['W-VIDEO'])
  })

  it('creates a file without a PDF durably with its publication fields', async () => {
    const r = recorder({}, draft({ kind: 'reference', pdf: null, title: 'Tide tables', docType: 'book', isbn: '9780195117899', publisher: 'Coast Press', pdfPublished: '01/02/1974' }))
    await saveNewFile(r.deps)
    expect(r.requests).toHaveLength(0)
    expect(r.durable[0].fields).toMatchObject({
      title: 'Tide tables', doc_type: 'book', source: null, isbn: '9780195117899', publisher: 'Coast Press', published_date: '1974-02-01', urldate: '',
    })
  })

  it('creates an item of the Internet Archive that plays at its site with its publication fields', async () => {
    const url = 'https://archive.org/details/harbour'
    const kept = { kind: 'source' as const, pdf: null, title: 'Harbour books', docType: 'book', publisher: 'Coast Press', pdfSourceUrl: url }
    const r = recorder({}, draft({ ...kept, player: { url, picture: 'https://archive.org/services/img/harbour' } }))
    await saveNewFile(r.deps)
    expect(r.durable[0].fields).toMatchObject({
      title: 'Harbour books', doc_type: 'book', source: { kind: 'video', url }, publisher: 'Coast Press', urldate: '2026-11-17',
      thumb_url: 'https://archive.org/services/img/harbour',
    })
    expect(r.durable[0].fields).not.toHaveProperty('source_url')

    const entry = recorder({}, draft(kept))
    await saveNewFile(entry.deps)
    expect(entry.durable[0].fields).toMatchObject({ source: null, source_url: url, doc_type: 'book', thumb_url: '' })

    const untitled = recorder({}, draft({ ...kept, title: '' }))
    await saveNewFile(untitled.deps)
    expect(untitled.focused).toEqual(['title'])
  })

  it('creates an entry and gives it the pages of a library', async () => {
    const manifest = 'https://library.example/ms-7/manifest'
    const chosen = draft({ kind: 'library', pdf: null, title: 'Book of Hours', docType: 'archival', manifest, pdfSourceUrl: 'https://library.example/ms-7' })
    const asked: string[][] = []
    const r = recorder({ addLibraryPages: async (...sent) => { asked.push(sent); return true } }, chosen)
    await saveNewFile(r.deps)
    expect(r.durable[0].fields).toMatchObject({ source: null, source_url: 'https://library.example/ms-7', doc_type: 'archival' })
    expect(asked).toEqual([['W-VIDEO', manifest]])
    expect(r.opened).toEqual(['W-VIDEO'])

    const silent = recorder({ addLibraryPages: async () => false }, chosen)
    await saveNewFile(silent.deps)
    expect(message.text).toContain('did not send the pages')
    expect(silent.opened).toEqual(['W-VIDEO'])

    const offline = recorder({ offlineRefused: () => true }, chosen)
    await saveNewFile(offline.deps)
    expect([offline.durable, offline.opened]).toEqual([[], []])

    asked.length = 0
    let open = true
    const closed = recorder({
      stillOpening: () => open,
      createDurably: async () => { open = false; return { create: { entity_id: 'W-CLOSED' } } },
      addLibraryPages: async (...sent) => { asked.push(sent); return true },
    }, chosen)
    await saveNewFile(closed.deps)
    expect([asked, closed.opened]).toEqual([[['W-CLOSED', manifest]], []])
    expect(closed.status.join()).not.toContain('Getting')
  })

  it('says how large the PDF of the Internet Archive is, and why it did not come', async () => {
    const pdf = new SourcePdf('archive', 'harbour', 'harbour.pdf', '', 48 * 1024 * 1024)
    for (const [status, code, said] of [
      [502, 'SOURCE_UNAVAILABLE', 'The PDF did not come from the Internet Archive'], [503, 'SOURCE_BUSY', 'PRKS must wait'], [409, 'SOURCE_FILE_NOT_OFFERED', 'cannot be downloaded'],
    ] as const) {
      const r = recorder({}, draft({ kind: 'source', pdf }))
      fakeQueue(r, async () => json(status, { error: code, code }))
      await saveNewFile(r.deps)
      expect(r.status.some((text) => text.includes('Getting the PDF from the Internet Archive (48 MB)'))).toBe(true)
      expect(r.status.at(-1)).toContain(said)
      expect(r.opened).toEqual([])
      expect(r.requests.map(({ url }) => url)).toEqual(['/api/processing-items/from-source'])
    }
  })

  it('names the picture that was refused, and says where the ones before it are', async () => {
    const [one, two] = ['1.jpg', '2.jpg'].map((name) => new File(['x'], name, { type: 'image/jpeg' })) as [File, File]
    const r = recorder({}, draft({ kind: 'pictures', pdf: one, furtherPages: [two] }))
    let sent = 0
    fakeQueue(r, (method, url) => method === 'POST' && url === '/api/processing-items' && ++sent === 2
      ? Promise.resolve(json(415, { error: 'PROCESSING_NOT_THE_PICTURE', code: 'PROCESSING_NOT_THE_PICTURE', message: 'The upload is not the kind of picture that it was sent as.' }))
      : null)
    await saveNewFile(r.deps)
    expect(r.status.at(-1)).toMatch(/^“2\.jpg”: The upload is not the kind of picture.* The pictures that were sent stay in Files for Processing\./)
    expect(r.opened).toEqual([])
  })

  it('says that the Library has the file, and wants the PDF that a person downloads', async () => {
    const pdf = new SourcePdf('archive', 'harbour', 'harbour.pdf', '', 0)
    const shown: string[] = []
    const r = recorder({ createPdfWork: async () => { throw new SameFileInLibrary('PI-1') }, showSameFile: (id) => { shown.push(id) } }, draft({ kind: 'source', pdf }))
    await saveNewFile(r.deps)
    expect(shown).toEqual(['PI-1'])
    expect(r.status.at(-1)).toContain('has the same PDF already')
    expect(r.opened).toEqual([])

    const missing = recorder({}, draft({ kind: 'source', pdf: null, pdfMissing: true }))
    await saveNewFile(missing.deps)
    expect(missing.focused).toEqual(['itemFile'])
  })

  it('uses the fetched video title when Create was pressed before the preview filled it', async () => {
    const video = { kind: 'video' as const, pdf: null, videoUrl: 'https://www.youtube.com/watch?v=abc' }
    const blank = recorder({}, draft({ ...video, title: '' }))
    await saveNewFile(blank.deps)
    expect(blank.durable[0].fields.title).toBe('Lecture')

    const typed = recorder({}, draft({ ...video, title: 'My title' }))
    await saveNewFile(typed.deps)
    expect(typed.durable[0].fields.title).toBe('My title')
  })

  it('waits for a quick-created person and refuses to create without them', async () => {
    let finish: (added: boolean) => void = () => {}
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve
    })
    const r = recorder({ pendingPerson: () => pending })
    const run = saveNewFile(r.deps)
    expect(r.busy).toEqual([true])
    finish(false)
    await run
    expect(r.peopleErrors).toEqual([PERSON_NOT_ADDED()])
    expect(r.status).toEqual([NOTHING_SAVED()])
    expect(r.requests).toHaveLength(0)
  })

  it('refuses when a tag or playlist quick-create failed', async () => {
    const r = recorder({ pendingQuickCreates: () => [Promise.resolve(true), Promise.resolve(false)] })
    await saveNewFile(r.deps)
    expect(r.status).toEqual([ENRICHMENT_NOT_ADDED()])
    expect(r.requests).toHaveLength(0)
  })

  it('drops everything once the dialog was discarded during a wait', async () => {
    let finish: (added: boolean) => void = () => {}
    const r = recorder({
      pendingPerson: () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    })
    const run = saveNewFile(r.deps)
    r.open.value = false
    finish(true)
    await run
    expect(r.requests).toHaveLength(0)
    expect(r.status).toEqual([])
    expect(r.opened).toEqual([])
  })

  it('leaves a reopened dialog alone when an earlier opening create settles', async () => {
    let current = '3'
    let release: (res: Response) => void = () => {}
    const r = recorder({ stillOpening: () => current === '3' })
    fakeQueue(r, (_method, url) => (url.endsWith('/import') ? new Promise<Response>((resolve) => (release = resolve)) : null))
    const run = saveNewFile(r.deps)
    await vi.waitFor(() => expect(r.requests.at(-1)?.url).toBe('/api/processing-items/PI-1/import'))
    // Closed and opened again while the import was in flight.
    current = '4'
    release(json(200, { item_id: 'PI-1', work_id: 'W-OLD', title: 'Tide', created: true }))
    await run
    expect(r.opened).toEqual([])
    expect(r.status).toEqual([''])
  })

  it.each(['the first file', 'a further page'])('tells the end of a large file whose form was closed: %s', async (which) => {
    const large = new File(['%PDF'], 'atlas.pdf', { type: 'application/pdf' })
    const page = new File(['%PNG'], 'map.png', { type: 'image/png' })
    Object.defineProperty(which === 'a further page' ? page : large, 'size', { value: 17 * 1024 ** 2 })
    const closed = (createPdfWork: NewFileSaveDeps['createPdfWork']) => {
      let open = true
      return recorder({
        readDraft: () => draft({ pdf: large, furtherPages: [page], title: 'Atlas' }),
        stillOpening: () => open,
        createPdfWork: (...sent) => {
          open = false
          return createPdfWork(...sent)
        },
      })
    }
    const done = closed(() => Promise.resolve('W-9'))
    await saveNewFile(done.deps)
    expect(done.opened).toEqual([])
    expect(message).toMatchObject({ text: 'File Atlas created', open: { href: '#/works/W-9' } })

    await saveNewFile(closed(() => Promise.reject(new PrksApiError('The disk is full.', 507, 'STORAGE_FULL', { message: 'The disk is full.', item: null }))).deps)
    expect(message.text).toBe('atlas.pdf was not created: The disk is full.')
    await saveNewFile(closed(() => Promise.reject(new TypeError('Failed to fetch'))).deps)
    expect(message.text).toBe('The server did not answer for atlas.pdf. Look in Files for Processing.')
    await saveNewFile(closed(() => Promise.reject(new DOMException('stopped', 'AbortError'))).deps)
    expect(message.text).toBe('The upload of atlas.pdf was stopped. No file was created.')
    await saveNewFile(closed(() => Promise.reject(new PdfCreatedWithOtherDetails('W-7'))).deps)
    expect(message).toMatchObject({ text: 'atlas.pdf was created without the details of your form. Edit it there.', open: { href: '#/works/W-7' } })
    await saveNewFile(closed((...sent) => {
      sent[6]?.(2)
      return Promise.reject(new DOMException('stopped', 'AbortError'))
    }).deps)
    expect(message.text).toBe('The upload of a picture was stopped, so atlas.pdf was not created. The pictures before it are in Files for Processing.')
  })

  it('ignores a second press while this opening is creating', async () => {
    let release: (res: Response) => void = () => {}
    const r = recorder()
    const items = fakeQueue(r, (method) => (method === 'POST' ? null : new Promise<Response>((resolve) => (release = resolve))))
    const first = saveNewFile(r.deps)
    await vi.waitFor(() => expect(r.requests).toHaveLength(2))
    await saveNewFile(r.deps)
    expect(r.requests).toHaveLength(2)
    const held = items.get('key-1')
    if (held) held.revision = 2
    release(json(200, queueItem('PI-1', 'ready', 2)))
    await first
    expect(r.opened).toEqual(['W-PI-1'])
  })

  it('says why a refused step created nothing, and asks for another press when an answer was lost', async () => {
    let marked = 0
    const refused = recorder({ markCreated: () => (marked += 1) })
    fakeQueue(refused, (method) => (method === 'PATCH' ? Promise.resolve(json(400, { error: 'VALIDATION_ERROR', code: 'VALIDATION_ERROR', message: 'Invalid status_draft value.' })) : null))
    await saveNewFile(refused.deps)
    expect(refused.status.at(-1)).toBe(`Invalid status_draft value. ${PDF_KEPT()}`)
    expect(refused.opened).toEqual([])
    expect(marked).toBe(0)

    // A refused upload stored nothing.
    const tooBig = recorder({ markCreated: () => (marked += 1) })
    fakeQueue(tooBig, (method, url) => (method === 'POST' && url === '/api/processing-items'
      ? Promise.resolve(json(413, { error: 'PAYLOAD_TOO_LARGE', code: 'PAYLOAD_TOO_LARGE', message: 'The PDF is too large.' }))
      : null))
    await saveNewFile(tooBig.deps)
    expect(tooBig.status.at(-1)).toBe('The PDF is too large. Nothing was saved.')
    expect(marked).toBe(0)

    // A required scan without a clean verdict registered nothing; the same key works once the scanner is back.
    let scannerDown = true
    const unscanned = recorder({ markCreated: () => (marked += 1) })
    fakeQueue(unscanned, (method, url) => (scannerDown && method === 'POST' && url === '/api/processing-items'
      ? Promise.resolve(json(503, { error: 'MALWARE_SCAN_INCOMPLETE', code: 'MALWARE_SCAN_INCOMPLETE',
        message: 'The file could not be scanned for malware; send it again later.' }))
      : null))
    await saveNewFile(unscanned.deps)
    expect(unscanned.status.at(-1)).toBe('The file could not be scanned for malware; send it again later. Nothing was saved.')
    expect(unscanned.requests.filter((one) => one.url.endsWith('/import'))).toEqual([])
    expect(marked).toBe(0)
    scannerDown = false
    await saveNewFile(unscanned.deps)
    const uploads = unscanned.requests.filter((one) => one.method === 'POST' && one.url === '/api/processing-items')
    expect(uploads.map((one) => one.key)).toEqual(['key-1', 'key-1'])
    expect(unscanned.opened).toEqual(['W-PI-1'])
    expect(marked).toBe(1)

    // Another 503 stays unconfirmed.
    const busy = recorder({ markCreated: () => (marked += 1) })
    fakeQueue(busy, (method, url) => (method === 'POST' && url === '/api/processing-items'
      ? Promise.resolve(json(503, { error: 'SERVICE_UNAVAILABLE', code: 'SERVICE_UNAVAILABLE' }))
      : null))
    await saveNewFile(busy.deps)
    expect(busy.status.at(-1)).toBe(PDF_UNCONFIRMED())
    expect(marked).toBe(2)

    // The import may have committed: cached Work lists must read again.
    const droppedMarks: Array<{ people: boolean }> = []
    const dropped = recorder({ markCreated: (changes) => droppedMarks.push(changes) },
      draft({ roles: [{ person_id: 'P1', role_type: 'Author', credit_name: '' }] }))
    fakeQueue(dropped, (_method, url) => (url.endsWith('/import') ? Promise.reject(new Error('offline')) : null))
    await saveNewFile(dropped.deps)
    expect(dropped.status.at(-1)).toBe(PDF_UNCONFIRMED())
    expect(droppedMarks).toEqual([{ people: true }])

    const crashed = recorder()
    fakeQueue(crashed, (method) => (method === 'POST' ? Promise.resolve(json(500, { error: 'boom' })) : null))
    await saveNewFile(crashed.deps)
    expect(crashed.status.at(-1)).toBe(PDF_UNCONFIRMED())

    const unreadable = recorder()
    fakeQueue(unreadable, (_method, url) => (url.endsWith('/import') ? Promise.resolve(json(200, { ok: true })) : null))
    await saveNewFile(unreadable.deps)
    expect(unreadable.status.at(-1)).toBe(PDF_UNCONFIRMED())
    expect(unreadable.opened).toEqual([])
  })

  it('refuses on the Folder field when the chosen Folder is deleted before the draft write or the import', async () => {
    for (const step of ['PATCH', 'import']) {
      const r = recorder({}, draft({ folderId: 'F-1' }))
      fakeQueue(r, (method, url) => ((step === 'PATCH' ? method === 'PATCH' : url.endsWith('/import'))
        ? Promise.resolve(json(409, { error: 'FOLDER_NOT_FOUND', code: 'FOLDER_NOT_FOUND', message: 'The chosen folder no longer exists.' }))
        : null))
      await saveNewFile(r.deps)
      expect(r.errors).toEqual([['folder', FOLDER_GONE()]])
      expect(r.focused).toEqual(['folder'])
      expect(r.opened).toEqual([])
    }
  })

  it('finishes the same Work when Create is pressed again after a lost answer', async () => {
    const r = recorder()
    let lose = true
    const items = fakeQueue(r, (_method, url) => {
      if (!url.endsWith('/import') || !lose) return null
      lose = false
      return Promise.reject(new Error('lost'))
    })
    await saveNewFile(r.deps)
    expect(r.status.at(-1)).toBe(PDF_UNCONFIRMED())
    await saveNewFile(r.deps)
    expect(items.size).toBe(1)
    expect(r.requests.filter((req) => req.url === '/api/processing-items').map((req) => req.key)).toEqual(['key-1', 'key-1'])
    expect(r.requests.filter((req) => req.method === 'PATCH').map((req) => req.body?.revision)).toEqual([1, 2])
    expect(r.opened).toEqual(['W-PI-1'])
  })

  it('writes the draft again at the revision a queue edit moved it to', async () => {
    const r = recorder()
    let edited = false
    const items = fakeQueue(r, (method) => {
      if (method !== 'PATCH' || edited) return null
      edited = true
      const held = items.get('key-1')
      if (held) held.revision = 4
      return Promise.resolve(json(409, { error: 'REVISION_CONFLICT', code: 'REVISION_CONFLICT', item: queueItem('PI-1', 'ready', 4) }))
    })
    await saveNewFile(r.deps)
    expect(r.requests.filter((req) => req.method === 'PATCH').map((req) => req.body?.revision)).toEqual([1, 4])
    expect(r.opened).toEqual(['W-PI-1'])
  })

  it('refuses on the People field when a chosen Person is deleted before the draft write or the import', async () => {
    for (const step of ['PATCH', 'import']) {
      const r = recorder({}, draft({ roles: [{ person_id: 'P1', role_type: 'Author', credit_name: '' }] }))
      fakeQueue(r, (method, url) => ((step === 'PATCH' ? method === 'PATCH' : url.endsWith('/import'))
        ? Promise.resolve(json(409, { error: 'PERSON_NOT_FOUND', code: 'PERSON_NOT_FOUND', message: 'A person on this file no longer exists.' }))
        : null))
      await saveNewFile(r.deps)
      expect(r.peopleErrors).toEqual([PERSON_GONE()])
      expect(r.focused).toEqual(['people'])
      expect(r.opened).toEqual([])
    }
  })

  it('never takes a Work the queue imported before this submit wrote its draft as its own', async () => {
    // Imported between the upload and the draft write.
    let marked = 0
    const between = recorder({ markCreated: () => (marked += 1) })
    const items = fakeQueue(between, (method) => {
      const held = items.get('key-1')
      if (method === 'PATCH' && held) Object.assign(held, { status: 'imported', work: 'W-BARE' })
      return null
    })
    await saveNewFile(between.deps)
    expect(between.status.at(-1)).toBe(PDF_CREATED_WITH_OTHER_DETAILS())
    expect(between.requests.map((req) => req.method)).toEqual(['POST', 'PATCH'])
    expect(between.opened).toEqual([])
    expect(marked).toBe(1)

    // Imported after a press whose draft write was not confirmed.
    const before = recorder()
    fakeQueue(before).set('key-1', { id: 'PI-9', revision: 3, status: 'imported', work: 'W-BARE' })
    await saveNewFile(before.deps)
    expect(before.status.at(-1)).toBe(PDF_CREATED_WITH_OTHER_DETAILS())
    expect(before.opened).toEqual([])
  })

  it('reports a lost connection so the app goes offline', async () => {
    const noted: unknown[] = []
    vi.stubGlobal('prksOfflineNoteRequestFailure', () => noted.push('offline'))
    const r = recorder()
    fakeQueue(r, (method) => (method === 'PATCH' ? Promise.reject(new TypeError('Failed to fetch')) : null))
    await saveNewFile(r.deps)
    expect(noted).toEqual(['offline'])
    expect(r.status.at(-1)).toBe(PDF_UNCONFIRMED())
  })

  it('opens the Work an earlier press imported when its answer was lost', async () => {
    const r = recorder()
    let lose = true
    const items = fakeQueue(r, (_method, url) => {
      const held = items.get('key-1')
      if (!url.endsWith('/import') || !lose || !held) return null
      lose = false
      Object.assign(held, { status: 'imported', work: 'W-DONE', revision: held.revision + 1,
        choice: choiceOf(r.requests.at(-1)?.body) })
      return Promise.reject(new Error('lost'))
    })
    await saveNewFile(r.deps)
    expect(r.status.at(-1)).toBe(PDF_UNCONFIRMED())
    await saveNewFile(r.deps)
    // The upload answers the imported item; the import replay proves it was this press's.
    expect(r.requests.map((req) => req.method)).toEqual(['POST', 'PATCH', 'POST', 'POST', 'POST'])
    expect(r.opened).toEqual(['W-DONE'])
  })

  it('reports a lost connection while replaying the import of an imported item', async () => {
    const noted: unknown[] = []
    vi.stubGlobal('prksOfflineNoteRequestFailure', () => noted.push('offline'))
    const r = recorder()
    let imports = 0
    const items = fakeQueue(r, (_method, url) => {
      const held = items.get('key-1')
      if (!url.endsWith('/import') || !held) return null
      imports += 1
      if (imports === 1) {
        Object.assign(held, { status: 'imported', work: 'W-DONE', revision: held.revision + 1,
          choice: choiceOf(r.requests.at(-1)?.body) })
      }
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    await saveNewFile(r.deps)
    noted.length = 0
    await saveNewFile(r.deps)
    expect(r.requests.map((req) => req.method)).toEqual(['POST', 'PATCH', 'POST', 'POST', 'POST'])
    expect(noted).toEqual(['offline'])
    expect(r.status.at(-1)).toBe(PDF_UNCONFIRMED())
  })

  it('never takes a Work the queue imported after this submit wrote its draft as its own', async () => {
    for (const lostFirst of [false, true]) {
      let marked = 0
      const r = recorder({ markCreated: () => (marked += 1) })
      let imports = 0
      const items = fakeQueue(r, (method, url) => {
        const held = items.get('key-1')
        if (method !== 'POST' || !url.endsWith('/import') || !held || imports++ > 0) return null
        // The queue's own import, which records no form choice, lands first.
        Object.assign(held, { status: 'imported', work: 'W-QUEUE', revision: held.revision + 1, choice: null })
        return lostFirst ? Promise.reject(new Error('lost')) : null
      })
      await saveNewFile(r.deps)
      if (lostFirst) await saveNewFile(r.deps)
      expect(r.status.at(-1)).toBe(PDF_CREATED_WITH_OTHER_DETAILS())
      expect(r.opened).toEqual([])
      expect(marked).toBeGreaterThan(0)
    }
  })

  it('never takes the Work of an earlier press as its own once the fields changed', async () => {
    const input = draft()
    const r = recorder({}, input)
    let lose = true
    const items = fakeQueue(r, (_method, url) => {
      const held = items.get('key-1')
      if (!url.endsWith('/import') || !lose || !held) return null
      lose = false
      Object.assign(held, { status: 'imported', work: 'W-DONE', revision: held.revision + 1,
        choice: choiceOf(r.requests.at(-1)?.body) })
      return Promise.reject(new Error('lost'))
    })
    await saveNewFile(r.deps)
    input.title = 'Edited after the lost answer'
    await saveNewFile(r.deps)
    expect(r.status.at(-1)).toBe(PDF_CREATED_WITH_OTHER_DETAILS())
    expect(r.opened).toEqual([])
  })

  it('writes the draft again, once, when a queue edit lands before the import', async () => {
    const r = recorder()
    let edits = 0
    const items = fakeQueue(r, (method, url) => {
      const held = items.get('key-1')
      if (method !== 'POST' || !url.endsWith('/import') || !held || edits >= 1) return null
      edits += 1
      held.revision += 1
      return null
    })
    await saveNewFile(r.deps)
    expect(r.requests.map((req) => req.method)).toEqual(['POST', 'PATCH', 'POST', 'PATCH', 'POST'])
    expect(r.opened).toEqual(['W-PI-1'])

    const twice = recorder()
    const again = fakeQueue(twice, (method, url) => {
      const held = again.get('key-1')
      if (method === 'POST' && url.endsWith('/import') && held) held.revision += 1
      return null
    })
    await saveNewFile(twice.deps)
    expect(twice.requests.filter((req) => req.url.endsWith('/import'))).toHaveLength(2)
    expect(twice.opened).toEqual([])
    expect(twice.status.at(-1)).toContain(PDF_KEPT())
  })

  it('uploads again under a fresh key when the queue no longer holds the PDF or its Work', async () => {
    for (const gone of [{ status: 'deleted' as const, work: null }, { status: 'imported' as const, work: null }]) {
      const r = recorder()
      const items = fakeQueue(r)
      items.set('key-1', { id: 'PI-9', revision: 3, ...gone })
      await saveNewFile(r.deps)
      expect(r.requests.filter((req) => req.url === '/api/processing-items').map((req) => req.key)).toEqual(['key-1', 'key-2'])
      expect(r.opened).toEqual(['W-PI-1'])
    }
  })
})

describe('pdfUploadKeys', () => {
  it('keeps each opening its own key and draft receipt', () => {
    let next = 0
    const keysFor = pdfUploadKeys(() => `key-${++next}`)
    const pdf = new File(['%PDF-1.7'], 'a.pdf')
    const first = keysFor('1', pdf)
    expect(first.current()).toBe('key-1')
    const other = new File(['%PDF-1.7'], 'b.pdf')
    const second = keysFor('2', other)
    expect(second.current()).toBe('key-2')
    second.markDrafted({ wanted: '{}', revision: 2 })
    // A late answer to the discarded opening renews only its own key.
    expect(first.renew()).toBe('key-3')
    expect(second.current()).toBe('key-2')
    expect(second.drafted()).toEqual({ wanted: '{}', revision: 2 })
    expect(keysFor('2', other).current()).toBe('key-2')
  })
})
