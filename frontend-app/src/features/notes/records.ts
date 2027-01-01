import { computed, ref, shallowRef, toValue, watch, type MaybeRefOrGetter } from 'vue'
import { hashKey, useQuery, type QueryClient } from '@tanstack/vue-query'
import { isAbortError, prksApiRequest, PrksApiError } from '../../api/http'
import type { NoteDetail, NoteSummary } from '../../api/generated/openapi'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { decideAck } from '../../sync/reconcile'

export type NoteRow = NoteSummary
export type NoteRecord = NoteDetail

export interface NoteOperation {
  readonly op_id: string
  readonly operation: string
  readonly entity_type: string
  readonly entity_id: string
  readonly status: string
  readonly base_revision?: number | null
  readonly payload?: { readonly field?: unknown; readonly value?: unknown } | null
}

/** What the route needs to open one Note: the text base of its editor and the title to show. */
export interface NotePageRead {
  readonly note: NoteRecord
  readonly name: string
  readonly source: 'server' | 'cache'
  /** The server has not stored it yet. */
  readonly pendingCreate: boolean
}

/** PRKS does not answer, and this device keeps no copy. */
export class NotesUnavailable extends Error {}

const isNoteOperation = (op: unknown): op is NoteOperation =>
  !!op && (op as Partial<NoteOperation>).entity_type === 'note'

const operations = shallowRef<readonly NoteOperation[]>([])
let reads = 0
let newest: Promise<void> = Promise.resolve()
const listeners = new Set<() => void>()

/** Reads this device's unsent Note changes. A newer read wins, and a failed one keeps the last answer. */
export function refreshNoteOperations(): Promise<void> {
  const mine = (reads += 1)
  newest = (async () => {
    const rows = await window.prksNoteOperations?.()
    // Who waits for this read needs the answer of the newer one.
    if (mine !== reads) return newest
    // A listener reads the Notes again, which reads the queue again.
    if (!rows || JSON.stringify(rows) === JSON.stringify(operations.value)) return
    operations.value = rows
    for (const heard of listeners) heard()
  })()
  return newest
}

interface Acknowledged {
  readonly acknowledged: { readonly server_revision?: unknown }
  readonly op?: unknown
}

const NOTE_OPERATIONS = new Set(['CREATE_NOTE', 'SET_NOTE_FIELD', 'DELETE_NOTE'])

function acknowledgementOf(event: unknown): Acknowledged | null {
  const record = event as (Partial<Acknowledged> & { relayed?: unknown }) | null | undefined
  const ack = (record?.relayed ?? record) as Partial<Acknowledged> | null | undefined
  return ack?.acknowledged ? (ack as Acknowledged) : null
}

/** `held` with each field that `read` has at the same or a newer revision. */
function newestNote(held: NoteRecord, read: NoteRecord): NoteRecord {
  const current = (field: 'title' | 'text') => {
    const key = `${field}_revision` as const
    const from = decideAck({ ackRevision: read[key], heldRevision: held[key] }) === 'superseded' ? held : read
    return { [field]: from[field], [key]: from[key] }
  }
  const updated_at = read.updated_at > held.updated_at ? read.updated_at : held.updated_at
  return { ...held, ...current('title'), ...current('text'), updated_at }
}

/** The title that this device still sends for a Note, and what it was typed over (null: not known any more): the page shows it in place of the server's. */
export function unsentTitle(note: NoteRecord): { opId: string; base: { value: string | null; revision: number } } | null {
  const op = operations.value.filter(({ operation, entity_id, status, payload }) => operation === 'SET_NOTE_FIELD' &&
    entity_id === note.id && payload?.field === 'title' && status !== 'conflict' && status !== 'acknowledged').at(-1)
  if (!op || !Number.isSafeInteger(op.base_revision)) return null
  const revision = op.base_revision!
  return { opId: op.op_id, base: { value: revision === note.title_revision ? note.title : null, revision } }
}

type AcceptedTitle = (accepted: { opId: string; noteId: string; value: string; revision: number }) => void
const acceptedTitles = new Set<AcceptedTitle>()

/** Tells each title that the server accepted, with the operation that sent it. */
export function onAcceptedTitle(heard: AcceptedTitle): () => void {
  acceptedTitles.add(heard)
  return () => acceptedTitles.delete(heard)
}

/** The open Note takes the accepted value at once, so the next edit starts from its revision. */
function applyAcknowledged(client: QueryClient, ack: Acknowledged): void {
  const op = ack.op as NoteOperation
  const { field, value } = op.payload ?? {}
  const revision = ack.acknowledged.server_revision
  if (op.operation !== 'SET_NOTE_FIELD' || (field !== 'title' && field !== 'text')) return
  if (typeof value !== 'string' || typeof revision !== 'number') return
  client.setQueryData<NoteRecord | null>(prksQueryKeys.notes.detail(op.entity_id), (held) =>
    held && newestNote(held, { ...held, [field]: value, [`${field}_revision`]: revision }))
  if (field === 'title') {
    for (const heard of acceptedTitles) heard({ opId: op.op_id, noteId: op.entity_id, value, revision })
  }
}

/** A refused change says that the server holds another value: the next edit starts from it. */
async function hearQueue(client: QueryClient): Promise<void> {
  const refused = () => operations.value.filter((op) => op.status === 'conflict').map((op) => op.op_id)
  const before = new Set(refused())
  await refreshNoteOperations()
  if (refused().some((id) => !before.has(id))) void client.invalidateQueries({ queryKey: prksQueryKeys.notes.all() })
}

/** A name that another device changed reaches the open links with the next read of the list. */
function tellNewNames(client: QueryClient): void {
  const key = prksQueryKeys.notes.list()
  const names = () => {
    const rows = client.getQueryData<NoteRow[]>(key)
    return rows && JSON.stringify(rows.map((row) => [row.id, window.prksNoteName?.(row) ?? row.title]).sort())
  }
  let told = names()
  /** A read without an answer: whoever asked is open without the names. */
  let missed = false
  client.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.query.queryHash !== hashKey(key)) return
    if (event.action.type === 'error') missed = true
    const now = names()
    if (event.action.type !== 'success' || !now) return
    const news = missed || (told !== undefined && now !== told)
    told = now
    missed = false
    if (news) for (const heard of listeners) heard()
  })
}

let watchedClient: QueryClient | null = null

/** Follows every change of a Note, of this page and of other tabs, for the life of the page. */
export function watchNotes(client: QueryClient = prksQueryClient()): void {
  const subscribe = window.prksSync?.subscribe
  if (watchedClient === client || typeof subscribe !== 'function') return
  watchedClient = client
  tellNewNames(client)
  subscribe((event) => {
    const ack = acknowledgementOf(event)
    const op = ack?.op
    if (!ack || !isNoteOperation(op) || !NOTE_OPERATIONS.has(op.operation)) {
      void hearQueue(client)
      return
    }
    applyAcknowledged(client, ack)
    // The unsent changes leave the page only after the lists hold what they said.
    void client.cancelQueries({ queryKey: prksQueryKeys.notes.all() })
      .then(() => client.invalidateQueries({ queryKey: prksQueryKeys.notes.all() }))
      .then(refreshNoteOperations)
  })
  void refreshNoteOperations()
}

const effectiveFields = (note: NoteRecord) => window.prksEffectiveNoteFields?.(note, operations.value) ?? note
const effective = (rows: readonly NoteRow[]) => window.prksEffectiveNotes?.(rows, operations.value) ?? [...rows]

export interface NoteRecords {
  /** Every Note with the name that PRKS shows for it. */
  list(): Promise<{ id: string; title: string }[]>
  onChange(heard: () => void): () => void
}

/** The Notes for the command palette, the link suggestions and the Project picker. */
export function noteRecords(client: QueryClient = prksQueryClient()): NoteRecords {
  return {
    async list() {
      watchNotes(client)
      await refreshNoteOperations()
      const named = (rows: readonly NoteRow[]) =>
        effective(rows).map((row) => ({ id: row.id, title: window.prksNoteName?.(row) ?? row.title }))
      try {
        return named(await client.fetchQuery({
          queryKey: prksQueryKeys.notes.list(), queryFn: ({ signal }) => readList(signal), staleTime: 2_000,
        }))
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
          known: named(client.getQueryData<NoteRow[]>(prksQueryKeys.notes.list()) ?? []),
        })
      }
    },
    onChange(heard) {
      listeners.add(heard)
      return () => listeners.delete(heard)
    },
  }
}

const domain = () => window.PRKS_OFFLINE_DOMAIN_NOTES ?? 'notes'

async function readList(signal?: AbortSignal): Promise<NoteRow[]> {
  const read = window.prksOfflineReadList
  if (!read) return await prksApiRequest('/api/notes', { signal }) as NoteRow[]
  const answer = await read(window.PRKS_OFFLINE_NOTES_LIST_KEY ?? 'notes:index', '/api/notes', {
    signal, domain: domain(), preferCacheWhenOffline: true, validate: (value) => window.prksIsNoteList?.(value) === true,
  })
  if (answer.source === 'unavailable') throw new NotesUnavailable()
  return (answer.value ?? []) as NoteRow[]
}

async function readDetail(id: string, signal?: AbortSignal): Promise<{ note: NoteRecord | null; source: 'server' | 'cache' }> {
  const path = `/api/notes/${encodeURIComponent(id)}`
  const read = window.prksOfflineReadEntity
  if (!read) {
    try {
      return { note: await prksApiRequest(path, { signal }) as NoteRecord, source: 'server' }
    } catch (error) {
      if (error instanceof PrksApiError && error.status === 404) return { note: null, source: 'server' }
      throw error
    }
  }
  const answer = await read('note', id, path, {
    signal, domain: domain(), preferCacheWhenOffline: true, validate: (value) => window.prksIsNoteShape?.(value, id) === true,
  })
  if (answer.source === 'unavailable') throw new NotesUnavailable()
  return { note: answer.value as NoteRecord | null, source: answer.source }
}

function state(loaded: () => boolean, query: { isError: { value: boolean }; error: { value: unknown } }) {
  const failed = computed(() => query.isError.value && !isAbortError(query.error.value))
  const isLoaded = computed(loaded)
  return {
    loaded: isLoaded,
    loading: computed(() => !isLoaded.value && !failed.value),
    loadFailed: computed(() => failed.value && !isLoaded.value),
    refreshFailed: computed(() => failed.value && isLoaded.value),
  }
}

/** All Notes, the last changed first, with this device's unsent changes. */
export function useNotesList(client: QueryClient = prksQueryClient()) {
  watchNotes(client)
  const query = useQuery({
    queryKey: prksQueryKeys.notes.list(),
    queryFn: ({ signal }) => readList(signal),
    refetchOnMount: 'always',
  }, client)
  const notes = computed(() => effective(query.data.value ?? []))
  return {
    notes,
    ...state(() => query.data.value !== undefined || notes.value.length > 0, query),
    retry: () => void query.refetch(),
  }
}

const SEARCH_WAIT_MS = 200

/**
 * The Notes whose whole text the server found for `text`; null until it
 * answered, and without a connection. A list row holds only the start of a text.
 */
export function useNoteSearch(text: MaybeRefOrGetter<string>, client: QueryClient = prksQueryClient()) {
  const asked = ref('')
  let timer: ReturnType<typeof setTimeout> | undefined
  watch(() => toValue(text).trim(), (next, _before, stopped) => {
    clearTimeout(timer)
    if (!next) asked.value = ''
    else timer = setTimeout(() => { asked.value = next }, SEARCH_WAIT_MS)
    stopped(() => clearTimeout(timer))
  }, { immediate: true })
  const query = useQuery({
    queryKey: computed(() => prksQueryKeys.notes.search(asked.value)),
    queryFn: async ({ signal }) =>
      (await prksApiRequest('/api/notes', { query: { q: asked.value }, signal }) as NoteRow[]).map((row) => row.id),
    enabled: computed(() => !!asked.value),
    retry: false,
  }, client)
  const answered = computed(() => !!asked.value && asked.value === toValue(text).trim())
  return {
    found: computed(() => (answered.value && query.data.value ? new Set(query.data.value) : null)),
    failed: computed(() => answered.value && query.isError.value && !isAbortError(query.error.value)),
  }
}

/** A Note that another part of the page read from the server; null when the server has none. */
export function takeServerNote(id: string, read: NoteRecord | null, client: QueryClient = prksQueryClient()): void {
  const key = prksQueryKeys.notes.detail(id)
  const held = client.getQueryData<NoteRecord | null>(key)
  const next = read && held ? newestNote(held, read) : read
  if (JSON.stringify(next) === JSON.stringify(held)) return
  client.setQueryData(key, next)
  // Also without a list on the page: the links in other panes need the new name.
  void client.invalidateQueries({ queryKey: prksQueryKeys.notes.list(), refetchType: 'all' })
}

/** Call it before a read. The answer takes in what the page learned meanwhile: an accepted save, or that the Note was deleted. */
export function readBeside(id: string, client: QueryClient = prksQueryClient()): (read: NoteRecord | null) => NoteRecord | null {
  const held = () => client.getQueryData<NoteRecord | null>(prksQueryKeys.notes.detail(id))
  const before = held()
  return (read) => {
    const now = held()
    if (now === null && before !== null) return null
    return read && now ? newestNote(now, read) : read
  }
}

/** One Note as the server holds it, or as its unsent creation states it. `note` is null when there is none. */
export function useNoteDetail(noteId: MaybeRefOrGetter<string>, client: QueryClient = prksQueryClient()) {
  watchNotes(client)
  const unsent = computed(() => window.prksAcknowledgedNote?.(null, operations.value, toValue(noteId)) ?? null)
  const query = useQuery({
    queryKey: computed(() => prksQueryKeys.notes.detail(toValue(noteId))),
    enabled: computed(() => !unsent.value),
    queryFn: async ({ signal }) => {
      const id = toValue(noteId)
      const settle = readBeside(id, client)
      return settle((await readDetail(id, signal)).note)
    },
    // The route read the same Note just before the page.
    staleTime: 2_000,
  }, client)
  const note = computed<NoteRecord | null | undefined>(() => {
    const id = toValue(noteId)
    if (window.prksNoteIsGone?.(operations.value, id)) return null
    return query.data.value ?? unsent.value ?? query.data.value
  })
  const shown = computed(() => (note.value ? effectiveFields(note.value) : { title: '', text: '' }))
  return { note, title: computed(() => shown.value.title), text: computed(() => shown.value.text) }
}

export interface NoteText {
  readonly name: string
  readonly text: string
}

/** The name and the text that a Note has now, with the changes that wait on this device; null when there is none. */
export async function readNoteText(noteId: string, signal?: AbortSignal): Promise<NoteText | null> {
  const read = await readNoteForPage(noteId, signal)
  return read && { name: read.name, text: effectiveFields(read.note).text }
}

/** Reads one Note for its page; null when there is none. */
export async function readNoteForPage(
  noteId: string, signal?: AbortSignal, client: QueryClient = prksQueryClient(),
): Promise<NotePageRead | null> {
  watchNotes(client)
  await refreshNoteOperations()
  const pending = operations.value
  if (window.prksNoteIsGone?.(pending, noteId)) return null
  const unsent = window.prksAcknowledgedNote?.(null, pending, noteId) ?? null
  // The server answers 404 for a Note that only this device knows.
  const settle = readBeside(noteId, client)
  const read = unsent ? { note: null, source: 'cache' as const } : await readDetail(noteId, signal)
  const key = prksQueryKeys.notes.detail(noteId)
  const stored = settle(read.note)
  const note = stored ?? unsent
  if (!note) {
    client.setQueryData(key, null)
    return null
  }
  if (stored) client.setQueryData(key, stored)
  const shown = effectiveFields(note)
  return {
    note, source: read.source, pendingCreate: !stored,
    name: window.prksNoteName?.(shown) ?? shown.title,
  }
}
