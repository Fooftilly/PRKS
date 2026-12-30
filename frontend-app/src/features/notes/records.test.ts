import '../../../../frontend/js/note-state.js'
import { QueryClient } from '@tanstack/vue-query'
import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  noteRecords, readNoteForPage, refreshNoteOperations, useNoteDetail, useNoteSearch, useNotesList, watchNotes, takeServerNote,
  type NoteOperation, type NoteRecord,
} from './records'

const ID = 'N-' + '1'.repeat(32)
const NEW = 'N-' + '2'.repeat(32)
const stored = (over: Partial<NoteRecord> = {}): NoteRecord => ({
  id: ID, title: 'Tides', text: 'The moon', created_at: '2026-12-28 10:00:00', updated_at: '2026-12-28 10:00:00',
  title_revision: 1, text_revision: 1, ...over,
})
const row = (note = stored()) =>
  ({ id: note.id, title: note.title, excerpt: note.text, created_at: note.created_at, updated_at: note.updated_at })

let queue: NoteOperation[] = []
let hear: (event: unknown) => void = () => {}
let client: QueryClient
let scope: ReturnType<typeof effectScope>
const list = vi.fn()
const entity = vi.fn()
const op = (operation: string, entity_id: string, payload = {}, status = 'pending'): NoteOperation => ({
  op_id: `${operation}-${entity_id}-${queue.length}`, operation, entity_type: 'note', entity_id, status, payload,
  created_at: '2026-12-28T11:00:00.000Z',
} as NoteOperation)
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((done) => setTimeout(done, 0))
}

beforeEach(async () => {
  queue = []
  list.mockReset().mockImplementation(async () => ({ source: 'server', value: [row()] }))
  entity.mockReset().mockImplementation(async () => ({ source: 'server', value: stored() }))
  Object.assign(window, {
    prksSync: { store: { listOperations: async () => queue }, subscribe: (fn: typeof hear) => { hear = fn; return () => {} } },
    prksOfflineReadList: list,
    prksOfflineReadEntity: entity,
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  scope = effectScope()
  await refreshNoteOperations()
})
afterEach(() => {
  scope.stop()
  client.clear()
  vi.unstubAllGlobals()
  for (const name of ['prksSync', 'prksOfflineReadList', 'prksOfflineReadEntity']) delete (window as unknown as Record<string, unknown>)[name]
})

it('lists the Notes with the unsent ones of this device, and without the deleted ones', async () => {
  queue = [op('CREATE_NOTE', NEW, { title: 'On the train', text: '' })]
  const { notes, loaded } = scope.run(() => useNotesList(client))!
  await settle()
  expect(loaded.value).toBe(true)
  expect(notes.value.map((note) => note.title)).toEqual(['On the train', 'Tides'])
  queue = [...queue, op('DELETE_NOTE', ID)]
  hear({})
  await settle()
  expect(notes.value.map((note) => note.id)).toEqual([NEW])
})

it('opens an unsent Note without a read that the server cannot answer', async () => {
  queue = [op('CREATE_NOTE', NEW, { title: '', text: 'No network here' })]
  const read = await readNoteForPage(NEW, undefined, client)
  expect(read).toMatchObject({ pendingCreate: true, source: 'cache', name: 'No network here', note: { id: NEW } })
  expect(entity).not.toHaveBeenCalled()
})

it('waits for the newest read of the queue when another part of the page asks again', async () => {
  const answers: ((rows: NoteOperation[]) => void)[] = []
  window.prksSync!.store!.listOperations = () => new Promise((done) => answers.push(done as never))
  const opening = readNoteForPage(NEW, undefined, client)
  await nextTick()
  void refreshNoteOperations()
  await nextTick()
  const newest = answers.length - 1
  answers.slice(0, newest).forEach((answer) => answer([]))
  await settle()
  answers[newest]([op('CREATE_NOTE', NEW, { title: 'Late', text: '' })])
  expect((await opening)?.name).toBe('Late')
})

it('has no Note that the server does not know, or that this device deleted', async () => {
  entity.mockResolvedValue({ source: 'server', value: null })
  expect(await readNoteForPage(ID, undefined, client)).toBeNull()
  queue = [op('DELETE_NOTE', ID)]
  entity.mockClear()
  expect(await readNoteForPage(ID, undefined, client)).toBeNull()
  expect(entity).not.toHaveBeenCalled()
})

it('tells an unavailable Note from a missing one', async () => {
  entity.mockResolvedValue({ source: 'unavailable' })
  await expect(readNoteForPage(ID, undefined, client)).rejects.toThrow()
})

it('takes an accepted title at once, and never an older one', async () => {
  const read = await readNoteForPage(ID, undefined, client)
  expect(read?.name).toBe('Tides')
  const { note } = scope.run(() => useNoteDetail(ID, client))!
  watchNotes(client)
  entity.mockImplementation(() => new Promise(() => {}))
  const accepted = (value: string, server_revision: number) =>
    hear({ acknowledged: { server_revision }, op: op('SET_NOTE_FIELD', ID, { field: 'title', value }, 'acknowledged') })
  accepted('Winds', 3)
  expect(note.value).toMatchObject({ title: 'Winds', title_revision: 3 })
  accepted('Old', 2)
  expect(note.value).toMatchObject({ title: 'Winds', title_revision: 3 })
})

it('reads again when the server refuses a change', async () => {
  scope.run(() => useNoteDetail(ID, client))
  await settle()
  entity.mockClear()
  entity.mockImplementation(async () => ({ source: 'server', value: stored({ text: 'Elsewhere', text_revision: 2 }) }))
  queue = [op('SET_NOTE_FIELD', ID, { field: 'text', value: 'Mine' }, 'conflict')]
  hear({ refused: queue[0] })
  await settle()
  expect(entity).toHaveBeenCalledOnce()
})

it('tells its listeners only about a changed queue', async () => {
  const heard = vi.fn()
  const stop = noteRecords(client).onChange(heard)
  await noteRecords(client).list()
  expect(heard).not.toHaveBeenCalled()
  queue = [op('CREATE_NOTE', NEW, { title: 'Here', text: '' })]
  await noteRecords(client).list()
  await noteRecords(client).list()
  expect(heard).toHaveBeenCalledOnce()
  stop()
})

it('keeps the newer value of each field when a read is older in one of them', async () => {
  await readNoteForPage(ID, undefined, client)
  takeServerNote(ID, stored({ text: 'Accepted', text_revision: 2 }), client)
  takeServerNote(ID, stored({ title: 'Winds', title_revision: 2 }), client)
  const { note } = scope.run(() => useNoteDetail(ID, client))!
  expect(note.value).toMatchObject({ title: 'Winds', title_revision: 2, text: 'Accepted', text_revision: 2 })
})

it('opens a Note on the save that was accepted while its read was on the way', async () => {
  client.setQueryData(['notes', 'detail', ID], stored())
  let answer: (value: unknown) => void = () => {}
  entity.mockReturnValue(new Promise((done) => { answer = done }))
  const opening = readNoteForPage(ID, undefined, client)
  await settle()
  hear({
    acknowledged: { server_revision: 2 },
    op: op('SET_NOTE_FIELD', ID, { field: 'text', value: 'The moon and the sun' }),
  })
  answer({ source: 'server', value: stored() })
  expect((await opening)?.note).toMatchObject({ text: 'The moon and the sun', text_revision: 2, title_revision: 1 })
})

it('tells its listeners once about a name that another device changed', async () => {
  const records = noteRecords(client)
  await records.list()
  client.setQueryData(['notes', 'detail', ID], stored())
  const heard = vi.fn(() => void records.list())
  const stop = records.onChange(heard)
  const renamed = stored({ title: 'Ebb', title_revision: 2 })
  list.mockImplementation(async () => ({ source: 'server', value: [row(renamed)] }))
  takeServerNote(ID, renamed, client)
  await settle()
  await settle()
  expect(heard).toHaveBeenCalledTimes(1)
  expect(await records.list()).toEqual([{ id: ID, title: 'Ebb' }])
  stop()
})

it('tells its listeners about the first list after a read that failed', async () => {
  const answer = list.getMockImplementation()!
  list.mockRejectedValue(new Error('offline'))
  const records = noteRecords(client)
  await expect(records.list()).rejects.toThrow()
  const heard = vi.fn(() => void records.list())
  const stop = records.onChange(heard)
  await settle()
  heard.mockClear()
  list.mockImplementation(answer)
  expect(await records.list()).toHaveLength(1)
  await settle()
  await settle()
  expect(heard).toHaveBeenCalledOnce()
  stop()
})

it('tells its listeners after a failed read of a list that it had, also with the same names', async () => {
  const answer = list.getMockImplementation()!
  const records = noteRecords(client)
  await records.list()
  const heard = vi.fn(() => void records.list())
  const stop = records.onChange(heard)
  list.mockRejectedValue(new Error('down'))
  await client.invalidateQueries({ queryKey: ['notes', 'list'] })
  await expect(records.list()).rejects.toThrow()
  expect(heard).not.toHaveBeenCalled()
  list.mockImplementation(answer)
  await records.list()
  await settle()
  await settle()
  expect(heard).toHaveBeenCalledOnce()
  stop()
})

it('keeps a Note deleted when a read from before the delete answers late', async () => {
  client.setQueryData(['notes', 'detail', ID], stored())
  let answer: (value: unknown) => void = () => {}
  entity.mockReturnValue(new Promise((done) => { answer = done }))
  const { note } = scope.run(() => useNoteDetail(ID, client))!
  void client.refetchQueries({ queryKey: ['notes', 'detail', ID] })
  const opening = readNoteForPage(ID, undefined, client)
  await settle()
  takeServerNote(ID, null, client)
  answer({ source: 'server', value: stored() })
  expect(await opening).toBeNull()
  await settle()
  expect(note.value).toBeNull()
})

it('names a Note without a title by its text, for the pickers', async () => {
  list.mockResolvedValue({ source: 'server', value: [row(stored({ title: '', text: '# Moon\nmore' }))] })
  expect(await noteRecords(client).list()).toEqual([{ id: ID, title: 'Moon' }])
})

it('gives the pickers what this device knows when the read fails', async () => {
  queue = [op('CREATE_NOTE', NEW, { title: 'Here', text: '' })]
  list.mockRejectedValue(new Error('down'))
  await expect(noteRecords(client).list()).rejects.toMatchObject({ known: [{ id: NEW, title: 'Here' }] })
})

it('asks the server for the words of the whole text after a pause, and holds only the last answer', async () => {
  const fetched = vi.fn(async (_url: unknown) => new Response(JSON.stringify([row()]), { headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetched)
  const text = ref('')
  const { found } = scope.run(() => useNoteSearch(text, client))!
  text.value = 'ze'
  await nextTick()
  text.value = 'zeugma & more'
  await vi.waitFor(() => expect(found.value).toEqual(new Set([ID])))
  expect(fetched).toHaveBeenCalledOnce()
  expect(String(fetched.mock.calls[0][0])).toContain('q=zeugma+%26+more')
  text.value = 'other'
  await nextTick()
  expect(found.value).toBeNull()
})

it('calls a Note without a title by the text that this device still sends', async () => {
  entity.mockResolvedValue({ source: 'server', value: stored({ title: '', text: 'Old start' }) })
  queue = [{ ...op('SET_NOTE_FIELD', ID, { field: 'text', value: 'New start' }), base_revision: 1 }]
  await refreshNoteOperations()
  expect(await readNoteForPage(ID, undefined, client)).toMatchObject({ name: 'New start', note: { text: 'Old start', text_revision: 1 } })
  const { text } = scope.run(() => useNoteDetail(ID, client))!
  await settle()
  expect(text.value).toBe('New start')
})

it('keeps a newer title when an older read of the open Note ends later', async () => {
  let answer: (value: unknown) => void = () => {}
  entity.mockReturnValue(new Promise((done) => { answer = done }))
  client.setQueryData(['notes', 'detail', ID], stored(), { updatedAt: 1 })
  const { note } = scope.run(() => useNoteDetail(ID, client))!
  await settle()
  expect(entity).toHaveBeenCalledOnce()
  takeServerNote(ID, stored({ title: 'Winds', title_revision: 2 }), client)
  answer({ source: 'server', value: stored() })
  await settle()
  expect(note.value).toMatchObject({ title: 'Winds', title_revision: 2 })
})
