import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrksApiError } from '../../api/http'

const reachability = vi.hoisted(() => ({ noted: [] as unknown[] }))
vi.mock('../../api/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/http')>()),
  noteFinalPrksTransportFailure: (error: unknown) => { reachability.noted.push(error) },
}))
import { processingItemRow } from '../../api/processing-items.fixtures'
import type { ProcessingItem } from '../../api/processing-items'
import { alikeOfAdded, forgetAlike } from '../alike/added'
import { message } from '../undo/undo'
import { arrived, PROCESSING_IMPORT_BATCH_LIMIT, ProcessingQueue, repaintDraft, titleFromFilename, type ProcessingQueueApi } from './queue'

const NO_DUPLICATES = { items: [], works: [], more_items: false, more_works: false }

function fakeApi(overrides: Partial<ProcessingQueueApi> = {}): ProcessingQueueApi {
  return {
    list: vi.fn(async () => ({ items: [], nextCursor: null })),
    upload: vi.fn(),
    item: vi.fn(async (id: string) => item(id)),
    update: vi.fn(),
    remove: vi.fn(),
    importOne: vi.fn(),
    importMany: vi.fn(),
    ...overrides,
  } as ProcessingQueueApi
}

function item(id: string, extra: Partial<ProcessingItem> = {}): ProcessingItem {
  return processingItemRow({ id, original_filename: `${id}.pdf`, ...extra })
}

function refusal(status: number, message: string, current: ProcessingItem | null): PrksApiError {
  return new PrksApiError('REVISION_CONFLICT', status, 'REVISION_CONFLICT', { message, item: current })
}

describe('Processing queue', () => {
  it('pages the queue and reports the ready count', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ items: [item('a')], nextCursor: 'c' })
      .mockResolvedValueOnce({ items: [item('a'), item('b')], nextCursor: null })
    const counts: number[] = []
    const queue = new ProcessingQueue(fakeApi({ list }), (n) => counts.push(n))
    await queue.load()
    await queue.load(true)
    expect(list.mock.calls.map((call) => call[0])).toEqual([{ cursor: null }, { cursor: 'c' }])
    expect(queue.state.items.map((one) => one.id)).toEqual(['a', 'b'])
    expect(queue.state.nextCursor).toBeNull()
    expect(counts).toEqual([1, 2])
  })

  it('keeps a card with unsaved edits through a refresh that no longer lists it', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ items: [item('a')], nextCursor: 'c' })
      .mockResolvedValueOnce({ items: [item('b'), item('c')], nextCursor: null })
      .mockResolvedValueOnce({ items: [item('a')], nextCursor: 'c' })
    const queue = new ProcessingQueue(fakeApi({ list }))
    await queue.load()
    await queue.load(true)
    queue.setDirty('b', true)
    queue.toggle('b', true)
    queue.toggle('c', true)
    await queue.load()
    expect(queue.state.items.map((one) => one.id)).toEqual(['a', 'b'])
    expect([...queue.state.selected]).toEqual(['b'])
    expect(queue.state.dirty.has('b')).toBe(true)
  })

  it('reads after a pending write and reads again when a write overtakes the read', async () => {
    let finishRemove!: (row: ProcessingItem) => void
    const remove = vi.fn(() => new Promise<ProcessingItem>((resolve) => { finishRemove = resolve }))
    let finishList!: () => void
    const list = vi.fn()
      .mockResolvedValueOnce({ items: [item('a'), item('b')], nextCursor: null })
      // Taken before the removal below answers: it still lists 'a'.
      .mockImplementationOnce(() => new Promise((resolve) => {
        finishList = () => resolve({ items: [item('a'), item('b')], nextCursor: null })
      }))
      .mockResolvedValueOnce({ items: [item('b')], nextCursor: null })
    const update = vi.fn(async () => item('b', { revision: 2 }))
    const queue = new ProcessingQueue(fakeApi({ list, remove, update }))
    await queue.load()

    // A refresh while a removal is pending waits for it.
    const removing = queue.remove('a')
    const waiting = queue.load()
    await Promise.resolve()
    expect(list).toHaveBeenCalledTimes(1)
    finishRemove(item('a', { status: 'deleted' }))
    await removing
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))

    // A write that starts and ends while that read is in flight makes it stale.
    await queue.save('b', { title: 'B' } as never)
    finishList()
    await waiting
    expect(list).toHaveBeenCalledTimes(3)
    expect(queue.state.items.map((one) => one.id)).toEqual(['b'])
  })

  it('can be read while a large file goes up, and tells an open page when its own is closed', async () => {
    let finish!: () => void
    const large = new File(['%PDF-'], 'atlas.pdf', { type: 'application/pdf' })
    Object.defineProperty(large, 'size', { value: 17 * 1024 ** 2 })
    const upload = vi.fn(() => new Promise<never>((resolve) => {
      finish = () => resolve({ item: item('new'), created: true, duplicates: { items: [], works: [], more_items: false, more_works: false } } as never)
    }))
    const queue = new ProcessingQueue(fakeApi({ upload, list: vi.fn(async () => ({ items: [item('a')], nextCursor: null })) }))
    const sent = queue.upload([large])
    await vi.waitFor(() => expect(upload).toHaveBeenCalled())
    await queue.load()
    expect(queue.state.items.map((one) => one.id)).toEqual(['a'])
    const before = arrived.value
    queue.close()
    finish()
    await sent
    expect(arrived.value).toBe(before + 1)
  })

  it('keeps what became of a large file when the answer of its upload comes late', async () => {
    const finish: (() => void)[] = []
    const upload = vi.fn(() => new Promise<never>((resolve) => {
      const id = `new${finish.length}`
      finish.push(() => resolve({ item: item(id), created: true, duplicates: NO_DUPLICATES } as never))
    }))
    const queue = new ProcessingQueue(fakeApi({
      upload,
      list: vi.fn(async () => ({ items: [item('new0'), item('new1')], nextCursor: null })),
      update: vi.fn(async () => item('new0', { revision: 2, draft: { ...item('new0').draft, title: 'Atlas' } as never })),
      remove: vi.fn(async () => item('new1', { status: 'deleted' })),
    }))
    const files = ['atlas', 'map'].map((name) => {
      const large = new File(['%PDF-'], `${name}.pdf`, { type: 'application/pdf' })
      Object.defineProperty(large, 'size', { value: 17 * 1024 ** 2 })
      return queue.upload([large])
    })
    await vi.waitFor(() => expect(finish).toHaveLength(2))
    await queue.load()
    await queue.save('new0', { title: 'Atlas' } as never)
    await queue.remove('new1')
    finish.forEach((one) => one())
    await Promise.all(files)
    expect(queue.state.items.map(({ id, revision, draft }) => [id, revision, draft?.title])).toEqual([['new0', 2, 'Atlas']])
  })

  it.each([
    ['imported it', async () => item('new', { status: 'imported', draft: null }), []],
    ['deleted it', async () => { throw new PrksApiError('Gone.', 404) }, []],
    ['left it on a later page', async () => item('new', { revision: 3 }), [['new', 3]]],
  ])('asks for an item that left the list before the answer of its upload came: another tab %s', async (_name, ask, left) => {
    let finish!: () => void
    const upload = vi.fn(() => new Promise<never>((resolve) => { finish = () => resolve({ item: item('new'), created: true, duplicates: NO_DUPLICATES } as never) }))
    const list = vi.fn(async () => ({ items: [item('new')], nextCursor: null as string | null }))
    const queue = new ProcessingQueue(fakeApi({ upload, list, item: vi.fn(ask) }))
    const large = new File(['%PDF-'], 'atlas.pdf', { type: 'application/pdf' })
    Object.defineProperty(large, 'size', { value: 17 * 1024 ** 2 })
    const sent = queue.upload([large])
    await vi.waitFor(() => expect(upload).toHaveBeenCalled())
    await queue.load()
    list.mockResolvedValue({ items: [], nextCursor: null })
    await queue.load()
    finish()
    await sent
    expect(queue.state.items.map(({ id, revision }) => [id, revision])).toEqual(left)
    expect(queue.state.uploads.map(({ state }) => state)).toEqual(['done'])
  })

  it('tells why a file was not added after its page was closed', async () => {
    let refuse!: () => void
    const upload = vi.fn(() => new Promise<never>((_resolve, reject) => { refuse = () => reject(new PrksApiError('The disk is full.', 507, 'STORAGE_FULL', { message: 'The disk is full.', item: null })) }))
    const queue = new ProcessingQueue(fakeApi({ upload }))
    const sent = queue.upload([new File(['%PDF-'], 'atlas.pdf', { type: 'application/pdf' })])
    await vi.waitFor(() => expect(upload).toHaveBeenCalled())
    queue.close()
    refuse()
    await sent
    expect(message.text).toBe('atlas.pdf was not added to Files for Processing: The disk is full.')
  })

  it('does not say that a file was not added when the answer was lost', async () => {
    let lose!: () => void
    const upload = vi.fn(() => new Promise<never>((_resolve, reject) => { lose = () => reject(new TypeError('Failed to fetch')) }))
    const queue = new ProcessingQueue(fakeApi({ upload }))
    const sent = queue.upload([new File(['%PDF-'], 'atlas.pdf', { type: 'application/pdf' })])
    await vi.waitFor(() => expect(upload).toHaveBeenCalled())
    queue.close()
    lose()
    await sent
    expect(message.text).toBe('The server did not answer for atlas.pdf. Look in Files for Processing.')
  })

  it('reads the queue again when uploads kept arriving while it was read', async () => {
    let arriving = 5
    const list = vi.fn(async () => {
      if (arriving) {
        arriving -= 1
        arrived.value += 1
      }
      return { items: [item(`left${arriving}`)], nextCursor: null }
    })
    const queue = new ProcessingQueue(fakeApi({ list }))
    await queue.load()
    await vi.waitFor(() => expect(queue.state.loaded).toBe(true))
    expect(queue.state.items.map((one) => one.id)).toEqual(['left0'])
  })

  it('shows what was in the queue when its own uploads overtake every attempt of the first read', async () => {
    let uploads = 3
    const list = vi.fn(async () => {
      if (uploads) await queue.upload([new File(['%PDF-'], `${uploads--}.pdf`, { type: 'application/pdf' })])
      return { items: [item('old')], nextCursor: null }
    })
    const upload = vi.fn(async (file: File) => ({ item: item(file.name), created: true, duplicates: NO_DUPLICATES }))
    const queue: ProcessingQueue = new ProcessingQueue(fakeApi({ list, upload }))
    await queue.load()
    await vi.waitFor(() => expect(queue.state.loaded).toBe(true))
    expect(queue.state.items.map(({ id }) => id)).toEqual(['old'])
  })

  it.each([false, true])('shows an upload that arrived while the queue was being read (next page: %s)', async (more) => {
    let answer!: () => void
    const list = vi.fn(async () => ({ items: [item('a')], nextCursor: 'next' as string | null }))
    const queue = new ProcessingQueue(fakeApi({ list }))
    await queue.load()
    list.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ items: [item('a')], nextCursor: null }) }))
    const read = queue.load(more)
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    list.mockResolvedValue({ items: [item('new'), item('a')], nextCursor: null })
    arrived.value += 1
    answer()
    await read
    await vi.waitFor(() => expect(queue.state.items.map((one) => one.id)).toContain('new'))
  })

  it('forgets an upload that somebody stopped', async () => {
    const queue = new ProcessingQueue(fakeApi({ upload: vi.fn(() => Promise.reject(new DOMException('stopped', 'AbortError'))) }))
    await queue.upload([new File(['%PDF-'], 'a.pdf', { type: 'application/pdf' })])
    expect(queue.state.uploads).toEqual([])
    expect(queue.state.uploading).toBe(0)
  })

  it('splits a large selection into requests within the server batch limit', async () => {
    const many = Array.from({ length: PROCESSING_IMPORT_BATCH_LIMIT + 2 }, (_, i) => item(`i${i}`))
    const importMany = vi.fn(async (ids: readonly string[]) =>
      ids.map((id) => ({ item_id: id, ok: true, work_id: `W-${id}`, title: 'Tide', created: true, code: null, message: '', item: null })))
    const queue = new ProcessingQueue(fakeApi({ list: vi.fn(async () => ({ items: many, nextCursor: null })), importMany }))
    await queue.load()
    for (const one of many) queue.toggle(one.id, true)
    await queue.importSelected()
    expect(importMany.mock.calls.map((call) => call[0].length)).toEqual([PROCESSING_IMPORT_BATCH_LIMIT, 2])
    expect(queue.state.items).toEqual([])
  })

  it('retires only the removed upload and keeps failed files available for review', async () => {
    const queue = new ProcessingQueue(fakeApi({
      upload: vi.fn(async () => ({ item: item('a'), created: true, duplicates: NO_DUPLICATES })),
      remove: vi.fn(async () => item('a', { status: 'deleted' })),
    }))
    await queue.upload([new File(['%PDF-'], 'a.pdf'), new File(['notes'], 'notes.txt')])
    expect(queue.state.uploads).toHaveLength(2)
    await queue.remove('a')
    expect(queue.state.uploads.map(note => note.filename)).toEqual(['notes.txt'])
  })

  it('uploads each PDF with its own key and refuses other files', async () => {
    const keys: string[] = []
    const upload = vi.fn(async (file: File, key: string) => {
      keys.push(key)
      return { item: item(file.name), created: file.name !== 'again.pdf', duplicates: NO_DUPLICATES }
    })
    const queue = new ProcessingQueue(fakeApi({ upload }))
    await queue.upload([
      new File(['%PDF-'], 'one.pdf', { type: 'application/pdf' }),
      new File(['Some notes'], 'notes.txt', { type: 'text/plain' }),
      new File(['%PDF-'], 'again.pdf'),
    ])
    expect(upload).toHaveBeenCalledTimes(2)
    expect(queue.state.uploads.map(note => note.alreadyQueued)).toEqual([false, undefined, true])
    expect(new Set(keys).size).toBe(2)
    expect(queue.state.uploads.map((one) => [one.filename, one.state, one.message()])).toEqual([
      ['one.pdf', 'done', 'Added to the queue.'],
      ['notes.txt', 'failed', 'This is a text. PRKS cannot open it yet. Save it as a PDF and add that.'],
      ['again.pdf', 'done', 'Already in the queue.'],
    ])
    expect(queue.state.items.map((one) => one.id)).toEqual(['one.pdf', 'again.pdf'])
    window.prksI18n!.setPreference('en-XA')
    try {
      expect(queue.state.uploads.every((one) => one.message().includes('⟦'))).toBe(true)
    } finally {
      window.prksI18n!.setPreference('en')
    }
    expect(queue.state.uploads[1]?.message()).toBe('This is a text. PRKS cannot open it yet. Save it as a PDF and add that.')
  })

  it('shows progress while a file goes up, and no item for a failed upload', async () => {
    let release: (() => void) | null = null
    const seen: number[] = []
    const queue = new ProcessingQueue(fakeApi({
      upload: vi.fn((file: File, _key: string, onProgress: (sent: number, total: number) => void) => {
        onProgress(50, 200)
        seen.push(queue.state.uploads[0].percent)
        if (file.name === 'bad.pdf') return Promise.reject(new PrksApiError('PROCESSING_NOT_A_PDF', 415, 'PROCESSING_NOT_A_PDF', { message: 'The upload is not a PDF.', item: null }))
        return new Promise((resolve) => {
          release = () => resolve({ item: item('good'), created: true, duplicates: NO_DUPLICATES })
        })
      }) as ProcessingQueueApi['upload'],
    }))
    const running = queue.upload([new File(['%PDF-'], 'good.pdf', { type: 'application/pdf' }), new File(['%PDF-'], 'bad.pdf', { type: 'application/pdf' })])
    await vi.waitFor(() => expect(seen).toEqual([25]))
    expect(queue.state.uploads[0].state).toBe('sending')
    expect(queue.state.items).toEqual([])
    release!()
    await running
    expect(queue.state.uploads.map((one) => [one.state, one.percent, one.message()])).toEqual([
      ['done', 100, 'Added to the queue.'],
      ['failed', 25, 'The upload is not a PDF.'],
    ])
    expect(queue.state.items.map((one) => one.id)).toEqual(['good'])
  })

  it('names an upload\'s duplicates and the item it became', async () => {
    const duplicates = { items: [], works: [{ id: 'W-1', title: 'Old' }], more_items: false, more_works: false }
    const queue = new ProcessingQueue(fakeApi({ upload: vi.fn(async () => ({ item: item('a'), created: true, duplicates })) }))
    await queue.upload([new File(['%PDF-'], 'a.pdf', { type: 'application/pdf' })])
    expect(queue.state.uploads[0].duplicates).toEqual(duplicates)
    expect(queue.state.uploads[0].itemId).toBe('a')
  })

  it('sends the Folder with the files and says when a new draft did not get it', async () => {
    const upload = vi.fn(async (file: File, _key: string, _progress: unknown, folderId?: string) => ({
      item: item(file.name.slice(0, -4), { draft: { target_folder_id: file.name === 'a.pdf' ? folderId : '' } as never }),
      created: file.name !== 'old.pdf', duplicates: NO_DUPLICATES,
    }))
    const update = vi.fn()
    const queue = new ProcessingQueue(fakeApi({ update, upload }))
    await queue.upload(['a.pdf', 'old.pdf', 'c.pdf'].map(name => new File(['%PDF-'], name)), 'F-1')
    expect(upload.mock.calls.map(call => call[3])).toEqual(['F-1', 'F-1', 'F-1'])
    expect(update).not.toHaveBeenCalled()
    expect(queue.state.uploads.map(one => one.message())).toEqual([
      'Added to the queue.', 'Already in the queue.', 'The file is in the queue, but PRKS could not fill in the folder. Choose it below.',
    ])
  })

  it.each([['first', ['a', 'b']], ['second', ['b', 'a']]])('offers the merge of two equal uploads when the %s is imported first', async (_name, order) => {
    const queue = new ProcessingQueue(fakeApi({
      list: vi.fn(async () => ({ items: [item('a'), item('b')], nextCursor: null })),
      upload: vi.fn(async (file: File) => file.name === 'b.pdf'
        ? { item: item('b'), created: true, duplicates: { ...NO_DUPLICATES, items: [{ id: 'a', original_filename: 'a.pdf' }] } }
        : { item: item('a'), created: true, duplicates: NO_DUPLICATES }),
      importOne: vi.fn(async (id: string) => ({ itemId: id, workId: `W-${id}`, title: id, created: true })),
      importMany: vi.fn(async (ids: readonly string[]) => ids.map(id => ({ item_id: id, ok: true, work_id: `W-${id}`, title: id, code: null, created: true, item: null, message: null }))),
    }))
    await queue.upload(['a.pdf', 'b.pdf'].map(name => new File(['%PDF-'], name, { type: 'application/pdf' })))
    await queue.load()
    for (const id of order) await queue.importOne(id)
    const [before, last] = order.map(id => `W-${id}`) as [string, string]
    expect(alikeOfAdded(last)).toEqual([{ id: before, title: before.slice(2), author: '', year: '', folder: null, match: 'file' }])
    expect(alikeOfAdded(before)).toEqual([])
    forgetAlike(last)

    queue.state.imported = []
    await queue.load()
    for (const id of order) queue.toggle(id, true)
    await queue.importSelected()
    expect([...alikeOfAdded('W-a'), ...alikeOfAdded('W-b')]).toHaveLength(1)
    forgetAlike('W-a')
    forgetAlike('W-b')
  })

  it('saves at the painted revision and repaints a stale item as it now is', async () => {
    const update = vi.fn()
      .mockResolvedValueOnce(item('a', { revision: 2 }))
      .mockRejectedValueOnce(refusal(409, 'The item changed since that revision.', item('a', { revision: 5 })))
    const queue = new ProcessingQueue(fakeApi({
      list: vi.fn(async () => ({ items: [item('a')], nextCursor: null })),
      update,
    }))
    await queue.load()
    await expect(queue.save('a', { title: 'T' })).resolves.toBe(2)
    expect(update.mock.calls[0]).toEqual(['a', 1, { title: 'T' }])
    await expect(queue.save('a', { title: 'U' })).resolves.toBeNull()
    expect(update.mock.calls[1]).toEqual(['a', 2, { title: 'U' }])
    expect(queue.state.items[0].revision).toBe(5)
    expect(queue.state.errors.a?.()).toBe('The item changed since that revision.')
  })

  it('drops an item a refusal says was imported elsewhere', async () => {
    const queue = new ProcessingQueue(fakeApi({
      list: vi.fn(async () => ({ items: [item('a')], nextCursor: null })),
      importOne: vi.fn(async () => { throw refusal(409, 'The item has already been imported.', item('a', { status: 'imported', draft: null })) }),
    }))
    await queue.load()
    await queue.importOne('a')
    expect(queue.state.items).toEqual([])
    expect(queue.state.errors.a).toBeUndefined()
  })

  it('imports one item and links its Work', async () => {
    const counts: number[] = []
    const queue = new ProcessingQueue(fakeApi({
      list: vi.fn(async () => ({ items: [item('a'), item('b')], nextCursor: null })),
      importOne: vi.fn(async () => ({ itemId: 'a', workId: 'W-9', title: 'Tide', created: true })),
    }), (n) => counts.push(n))
    await queue.load()
    await queue.importOne('a')
    expect(queue.state.items.map((one) => one.id)).toEqual(['b'])
    expect(queue.state.imported).toEqual([{ itemId: 'a', title: 'Tide', workId: 'W-9' }])
    expect(counts.at(-1)).toBe(1)
  })

  it('imports the selected items and keeps each failure with its message', async () => {
    const importMany = vi.fn(async () => [
      { item_id: 'a', ok: true, work_id: 'W-1', title: 'Tide', created: true, code: null, message: null, item: null },
      { item_id: 'c', ok: false, work_id: null, title: null, created: false, code: 'PROCESSING_OBJECT_MISSING', message: 'The item\'s stored file is missing.', item: null },
    ])
    const queue = new ProcessingQueue(fakeApi({
      list: vi.fn(async () => ({ items: [item('a'), item('b'), item('c')], nextCursor: null })),
      importMany,
    }))
    await queue.load()
    queue.toggle('c', true)
    queue.toggle('a', true)
    await queue.importSelected()
    expect(importMany).toHaveBeenCalledWith(['a', 'c'])
    expect(queue.state.items.map((one) => one.id)).toEqual(['b', 'c'])
    expect(Object.keys(queue.state.errors)).toEqual(['c'])
    expect(queue.state.errors.c?.()).toBe('The item\'s stored file is missing.')
    expect(queue.state.imported.map((one) => one.workId)).toEqual(['W-1'])
    expect([...queue.state.selected]).toEqual(['c'])
    expect(queue.state.busy.size).toBe(0)
  })

  it('asks for what the server read in a new PDF until it answers, then stops', async () => {
    vi.useFakeTimers()
    try {
      const pdf = { state: 'read' as const, page_count: 3, title: 'Tide', author_text: '', year: '', doi: '', isbn: '', publisher: '', first_line: '', has_text: true }
      const filled = item('a', { pdf, draft: { ...item('a').draft!, title: 'Tide' } })
      const ask = vi.fn().mockResolvedValueOnce(item('a')).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue(filled)
      const queue = new ProcessingQueue(fakeApi({ list: vi.fn(async () => ({ items: [item('a'), item('b', { pdf })], nextCursor: null })), item: ask }))
      await queue.load()
      expect(ask).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5000)
      expect(ask.mock.calls).toEqual([['a'], ['a'], ['a']])
      expect(queue.state.items[0]).toEqual(filled)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(ask).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never paints a draft of another revision with what the PDF says, and stops when the page closes', async () => {
    vi.useFakeTimers()
    try {
      const pdf = { state: 'read' as const, page_count: 3, title: 'Tide', author_text: '', year: '', doi: '', isbn: '', publisher: '', first_line: '', has_text: true }
      const ask = vi.fn(async (id: string) => item(id, { pdf: id === 'a' ? pdf : null, revision: 4, draft: { ...item('a').draft!, title: 'Theirs' } }))
      const queue = new ProcessingQueue(fakeApi({ list: vi.fn(async () => ({ items: [item('a'), item('b')], nextCursor: null })), item: ask }))
      await queue.load()
      await vi.advanceTimersByTimeAsync(700)
      expect(queue.state.items[0]).toEqual(item('a', { pdf }))
      queue.close()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(ask.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reaches every new file when the first ones are gone or do not answer', async () => {
    vi.useFakeTimers()
    try {
      const pdf = { state: 'read' as const, page_count: 3, title: 'Tide', author_text: '', year: '', doi: '', isbn: '', publisher: '', first_line: '', has_text: true }
      const gone = [...Array.from({ length: 48 }, (_, n) => `gone-${n}`), 'f']
      const ask = vi.fn(async (id: string) => {
        if (id === 'f') throw new TypeError('offline')
        return item(id, gone.includes(id) ? { status: 'imported', draft: null } : { pdf })
      })
      const queue = new ProcessingQueue(fakeApi({ list: vi.fn(async () => ({ items: [...gone, 'g'].map(id => item(id)), nextCursor: null })), item: ask }))
      await queue.load()
      await vi.runAllTimersAsync()
      expect(queue.state.items.find(one => one.id === 'g')?.pdf).toEqual(pdf)
      expect(ask.mock.calls.filter(([id]) => id === 'gone-0')).toHaveLength(1)
      expect(ask.mock.calls.length).toBeLessThan(70)
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves the row of an imported file where it stood, also when the next file goes too', async () => {
    const importOne = vi.fn(async (id: string) => ({ itemId: id, workId: 'W-' + id, title: 'Work ' + id, created: true }))
    const queue = new ProcessingQueue(fakeApi({
      list: vi.fn(async () => ({ items: ['a', 'b', 'c'].map(id => item(id)), nextCursor: null })), importOne,
    }))
    await queue.load()
    await queue.importOne('a')
    expect(queue.state.departures).toEqual([{ id: 'a', before: 'b', count: 1, title: 'Work a', workId: 'W-a' }])
    await queue.importOne('b')
    expect(queue.state.departures.map(one => [one.id, one.before])).toEqual([['a', 'c'], ['b', 'c']])
    queue.forget('a')
    expect(queue.state.departures.map(one => one.id)).toEqual(['b'])
  })

  it('removes an item', async () => {
    const queue = new ProcessingQueue(fakeApi({
      list: vi.fn(async () => ({ items: [item('a')], nextCursor: null })),
      remove: vi.fn(async () => item('a', { status: 'deleted', draft: null })),
    }))
    await queue.load()
    queue.toggle('a', true)
    await queue.remove('a')
    expect(queue.state.items).toEqual([])
    expect(queue.state.selected.size).toBe(0)
  })

  it('shows a failed read and keeps the painted items', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ items: [item('a')], nextCursor: null })
      .mockRejectedValueOnce(new TypeError('offline'))
    const queue = new ProcessingQueue(fakeApi({ list }))
    await queue.load()
    await queue.load()
    expect(queue.state.items.map((one) => one.id)).toEqual(['a'])
    expect(queue.state.loadError()).toBe('Could not load the Processing queue.')
    window.prksI18n!.setPreference('en-XA')
    try {
      expect(queue.state.loadError()).toContain('⟦')
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })

  describe('review regressions', () => {
    afterEach(() => vi.unstubAllGlobals())

    it('never imports a selected card with unsaved edits in a batch', async () => {
      const importMany = vi.fn()
      const importOne = vi.fn()
      const queue = new ProcessingQueue(fakeApi({
        list: vi.fn(async () => ({ items: [item('a'), item('b')], nextCursor: null })),
        importMany,
        importOne,
      }))
      await queue.load()
      queue.toggle('a', true)
      queue.toggle('b', true)
      queue.setDirty('b', true)
      await queue.importSelected()
      await queue.importOne('b')
      expect(importMany).not.toHaveBeenCalled()
      expect(importOne).not.toHaveBeenCalled()
      expect(queue.state.items.map((one) => one.id)).toEqual(['a', 'b'])
      queue.setDirty('b', false)
      importMany.mockResolvedValueOnce([])
      await queue.importSelected()
      expect(importMany).toHaveBeenCalledWith(['a', 'b'])
    })

    it('keeps each batch\'s progress on its own rows when drops overlap', async () => {
      const pending = new Map<string, () => void>()
      const queue = new ProcessingQueue(fakeApi({
        upload: vi.fn((file: File, _key: string, onProgress: (sent: number, total: number) => void) => {
          onProgress(1, 2)
          return new Promise((resolve) => {
            pending.set(file.name, () => resolve({ item: item(file.name), created: true, duplicates: NO_DUPLICATES }))
          })
        }) as ProcessingQueueApi['upload'],
      }))
      const first = queue.upload([new File(['%PDF-'], 'a.pdf', { type: 'application/pdf' })])
      await Promise.resolve()
      const second = queue.upload([new File(['%PDF-'], 'b.pdf', { type: 'application/pdf' })])
      await vi.waitFor(() => expect([...pending.keys()]).toEqual(['a.pdf', 'b.pdf']))
      pending.get('a.pdf')!()
      await first
      expect(queue.state.uploads.map((one) => [one.filename, one.state])).toEqual([
        ['a.pdf', 'done'],
        ['b.pdf', 'sending'],
      ])
      pending.get('b.pdf')!()
      await second
      expect(queue.state.uploads.map((one) => one.state)).toEqual(['done', 'done'])
      expect(queue.state.uploads.filter(note => note.batch === queue.state.uploadBatch).map(note => note.filename)).toEqual(['b.pdf'])
    })

    it('marks the offline caches changed for every import sent, even a failed one', async () => {
      const marks = vi.fn()
      vi.stubGlobal('prksMarkProcessingImportChanged', marks)
      const queue = new ProcessingQueue(fakeApi({
        list: vi.fn(async () => ({ items: [item('a'), item('b')], nextCursor: null })),
        importOne: vi.fn(async () => { throw new TypeError('offline') }),
        importMany: vi.fn(async () => [
          { item_id: 'b', ok: true, work_id: 'W-2', title: 'Tide', created: true, code: null, message: null, item: null },
        ]),
      }))
      await queue.load()
      await queue.importOne('a')
      queue.toggle('b', true)
      await queue.importSelected()
      expect(marks).toHaveBeenCalledTimes(2)
    })
  })
})

// The importer's own cases are in tests/pg/test_processing_queue.py (test_an_import_without_a_title_uses_the_file_name).
it.each([
  ['sample-paper.pdf', 'sample-paper'],
  ['On v2.1 draft.PDF', 'On v2.1 draft'],
  [' spaced .pdf', 'spaced'],
  ['.pdf', '.pdf'],
  ['..pdf', '..pdf'],
  ['noext', 'noext'],
])('names a Work without a title from %j as the importer does', (filename, title) => {
  expect(titleFromFilename(filename)).toBe(title)
})

describe('repaintDraft', () => {
  it('keeps a field edited while the save was in flight and takes the saved value for the rest', () => {
    const submitted = { title: 'Saved title', year: '2020' }
    const shown = { title: 'Saved title', year: '2021' } // the year was edited after Save
    const incoming = { title: 'Saved title', year: '2020' }
    expect(repaintDraft(shown, submitted, incoming)).toEqual({ title: 'Saved title', year: '2021' })
  })

  it('takes the item as it now is when nothing was submitted (a refusal or another change)', () => {
    expect(repaintDraft({ title: 'Mine' }, null, { title: 'Theirs' })).toEqual({ title: 'Theirs' })
  })
})

describe('queue reachability', () => {
  it('reports each failed queue call to PRKS reachability', async () => {
    reachability.noted.length = 0
    const down = () => new TypeError('PRKS API request failed.')
    const queue = new ProcessingQueue(fakeApi({
      list: vi.fn()
        .mockResolvedValueOnce({ items: [item('a'), item('b')], nextCursor: null })
        .mockRejectedValueOnce(down()),
      upload: vi.fn(async () => { throw down() }),
      update: vi.fn(async () => { throw down() }),
      importMany: vi.fn(async () => { throw down() }),
    }))
    await queue.load()
    await queue.load()
    await queue.upload([new File(['%PDF-'], 'x.pdf', { type: 'application/pdf' })])
    await queue.save('a', { title: 'T' })
    queue.toggle('b', true)
    await queue.importSelected()
    expect(reachability.noted).toHaveLength(4)
  })
})
