/**
 * Typed client for the PostgreSQL Processing queue (`/api/processing-items`,
 * docs/postgresql-architecture.md §11.5).
 * Transport types come from docs/api/openapi-processing-items.json. Runtime
 * parsers still check response shape. This module does not own caching or
 * write sequencing: the queue page does.
 */
import { isBookType } from '../features/book/formats'
import { isTextType } from '../features/text-file/formats'
import { isPictureType } from '../features/pictures/formats'
import { isSoundType } from '../features/sound/formats'
import { isVideoType } from '../features/video-file/formats'
import { sendLarge } from '../features/add-source/large-uploads'
import { LARGE_FILE_BYTES, OTHER_FILE } from './file-uploads'
import { SOURCE_REFUSALS, type SavedFrom } from './sources'
import { PrksApiError, prksApiRequest, serverExplanation } from './http'
import type { components } from './generated/openapi'

type Schemas = components['schemas']
export type ProcessingItem = Schemas['ProcessingItem']
export type ProcessingItemPdf = Schemas['ProcessingItemPdf']
export type ProcessingItemDraft = Schemas['ProcessingItemDraft']
export type ProcessingImportResult = Schemas['ProcessingImportResult']
export type ProcessingDuplicates = Schemas['ProcessingDuplicates']

export const PROCESSING_ITEMS_PATH = '/api/processing-items'
export const PROCESSING_ITEMS_PAGE_SIZE = 50

/** The draft fields the queue page edits. Roles and tags stay as drafted. */
export const PROCESSING_ITEM_EDIT_KEYS = ['title', 'author_text', 'year', 'doc_type', 'doi', 'isbn', 'target_folder_id'] as const
export type ProcessingItemEditKey = (typeof PROCESSING_ITEM_EDIT_KEYS)[number]
export type ProcessingItemEdit = Partial<Record<ProcessingItemEditKey, string>>

const DRAFT_TEXT_KEYS = [
  'abstract', 'author_text', 'doc_type', 'doi', 'edition', 'isbn', 'issue', 'journal', 'location',
  'pages', 'private_notes', 'published_date', 'publisher', 'source_url', 'status_draft',
  'target_folder_id', 'title', 'volume', 'year',
] as const

const STATUSES = ['ready', 'imported', 'deleted'] as const

/** A refusal as the queue answers it: its message, and the item as it now is when there is one. */
export interface ProcessingRefusal {
  message: string | null
  item: ProcessingItem | null
}

export class ProcessingItemsResponseError extends Error {
  constructor(what: string) {
    super(`PRKS answered an unexpected ${what}.`)
    this.name = 'ProcessingItemsResponseError'
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function text(value: unknown): value is string {
  return typeof value === 'string'
}

function nullableText(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function parseDraft(value: unknown): ProcessingItemDraft | null {
  const raw = record(value)
  if (!raw) return null
  for (const key of DRAFT_TEXT_KEYS) if (!text(raw[key])) return null
  if (!(raw.thumb_page === null || typeof raw.thumb_page === 'number')) return null
  if (!Array.isArray(raw.roles) || !Array.isArray(raw.tags)) return null
  return raw as unknown as ProcessingItemDraft
}

function parsePdf(value: unknown): ProcessingItemPdf | null {
  const raw = record(value)
  if (!raw || (raw.state !== 'read' && raw.state !== 'protected' && raw.state !== 'unreadable')) return null
  if (!(raw.page_count === null || typeof raw.page_count === 'number') || typeof raw.has_text !== 'boolean') return null
  for (const key of ['title', 'author_text', 'year', 'doi', 'first_line']) if (!text(raw[key])) return null
  return raw as unknown as ProcessingItemPdf
}

/** One queue item, or null when the value is not one. */
export function parseProcessingItem(value: unknown): ProcessingItem | null {
  const raw = record(value)
  if (!raw) return null
  if (!text(raw.id) || !raw.id || !text(raw.original_filename) || !text(raw.sha256)) return null
  if (!text(raw.created_at) || !text(raw.updated_at)) return null
  if (typeof raw.revision !== 'number' || typeof raw.byte_size !== 'number') return null
  if (!STATUSES.includes(raw.status as (typeof STATUSES)[number])) return null
  if (!nullableText(raw.imported_at) || !nullableText(raw.imported_work_id) || !nullableText(raw.deleted_at)) return null
  const draft = raw.draft === null ? null : parseDraft(raw.draft)
  if (raw.draft !== null && draft === null) return null
  if (raw.status === 'ready' && draft === null) return null
  return { ...(raw as unknown as ProcessingItem), draft, pdf: parsePdf(raw.pdf) }
}

function requireItem(value: unknown): ProcessingItem {
  const item = parseProcessingItem(value)
  if (!item) throw new ProcessingItemsResponseError('processing item')
  return item
}

function parseDuplicates(value: unknown): ProcessingDuplicates {
  const raw = record(value)
  const items = Array.isArray(raw?.items) ? raw.items : []
  const works = Array.isArray(raw?.works) ? raw.works : []
  return {
    items: items.filter((one) => text(record(one)?.id) && text(record(one)?.original_filename)) as ProcessingDuplicates['items'],
    works: works.filter((one) => text(record(one)?.id) && text(record(one)?.title)) as ProcessingDuplicates['works'],
    more_items: raw?.more_items === true,
    more_works: raw?.more_works === true,
  }
}

/** The refusal's message and item, kept on the error's `detail`. */
function readRefusal(payload: unknown): ProcessingRefusal {
  const raw = record(payload)
  return {
    message: raw && text(raw.message) && raw.message ? raw.message : null,
    item: raw ? parseProcessingItem(raw.item) : null,
  }
}

/** What a failed queue call says, for the page to show. */
export function processingRefusal(error: unknown): ProcessingRefusal | null {
  if (!(error instanceof PrksApiError)) return null
  const detail = error.detail as ProcessingRefusal | null
  return detail && typeof detail === 'object' ? detail : { message: null, item: null }
}

/** The text a failed queue call shows: the queue's message, else the envelope, else `fallback`. */
export function processingErrorMessage(error: unknown, fallback: string): string {
  const refusal = processingRefusal(error)
  if (refusal?.message) return refusal.message
  const explained = serverExplanation(error)
  if (explained && !/^[A-Z_]+$/.test(explained)) return explained
  return fallback
}

function itemPath(id: string, tail = ''): string {
  return `${PROCESSING_ITEMS_PATH}/${encodeURIComponent(id)}${tail}`
}

export function processingItemThumbnailUrl(id: string): string {
  return itemPath(id, '/thumbnail')
}

/** One item as it now is, or the marker that an import or a delete left. */
export async function getProcessingItem(id: string, signal?: AbortSignal): Promise<ProcessingItem> {
  return requireItem(await prksApiRequest(itemPath(id), { signal, readError: readRefusal }))
}

export interface ProcessingItemPage {
  items: ProcessingItem[]
  nextCursor: string | null
}

/** One page of `ready` items, oldest upload first. */
export async function listProcessingItems(
  options: { cursor?: string | null; limit?: number; signal?: AbortSignal } = {},
): Promise<ProcessingItemPage> {
  const query: Record<string, string> = { limit: String(options.limit ?? PROCESSING_ITEMS_PAGE_SIZE) }
  if (options.cursor) query.cursor = options.cursor
  const payload = record(await prksApiRequest(PROCESSING_ITEMS_PATH, { query, signal: options.signal, readError: readRefusal }))
  if (!payload || !Array.isArray(payload.items) || !nullableText(payload.next_cursor)) {
    throw new ProcessingItemsResponseError('processing queue page')
  }
  return { items: payload.items.map(requireItem), nextCursor: payload.next_cursor }
}

export interface ProcessingItemUploaded {
  item: ProcessingItem
  created: boolean
  duplicates: ProcessingDuplicates
}

/**
 * Upload one PDF, or one sound file, video, picture, e-book or text under its own content type. `key` is the upload's idempotency key: send the same key
 * again to retry, and the queue answers with the item it already holds. A large file goes up in parts,
 * and `largeUploads` tells how far it is. With `workId` the file goes beside the main file of that source at once.
 */
export async function uploadProcessingItem(
  file: Blob & { name?: string },
  key: string,
  options: { folderId?: string; workId?: string; onProgress?: (sent: number, total: number) => void } = {},
): Promise<ProcessingItemUploaded> {
  const typed = file.type === 'application/pdf' || (file.type === OTHER_FILE && !!options.workId) || isSoundType(file.type) || isVideoType(file.type) || isPictureType(file.type) || isBookType(file.type) || isTextType(file.type)
  if (file.size > LARGE_FILE_BYTES && file instanceof File) {
    const known = typed ? file : new File([file], file.name, { type: 'application/pdf', lastModified: file.lastModified })
    return uploadedAnswer(record(await sendLarge(file, known, key, options, readRefusal)))
  }
  const body = typed ? file : new Blob([file], { type: 'application/pdf' })
  const payload = record(await prksApiRequest(PROCESSING_ITEMS_PATH, {
    method: 'POST',
    body,
    headers: {
      'Idempotency-Key': key,
      'PRKS-Filename': encodeURIComponent(file.name || 'upload.pdf'),
      ...(options.folderId ? { 'PRKS-Folder-Id': options.folderId } : {}),
      ...(options.workId ? { 'PRKS-Work-Id': options.workId } : {}),
    },
    readError: readRefusal,
    onUploadProgress: options.onProgress,
  }))
  return uploadedAnswer(payload)
}

function uploadedAnswer(payload: Record<string, unknown> | null): ProcessingItemUploaded {
  if (!payload || typeof payload.created !== 'boolean') throw new ProcessingItemsResponseError('upload answer')
  return { item: requireItem(payload.item), created: payload.created, duplicates: parseDuplicates(payload.duplicates) }
}

/** The server downloads a PDF of an outside source into the queue. `key` is as for an upload. */
export async function takeSourcePdf(pdf: { source: string; id: string; name: string }, key: string): Promise<ProcessingItemUploaded> {
  return uploadedAnswer(record(await prksApiRequest(`${PROCESSING_ITEMS_PATH}/from-source`, {
    method: 'POST',
    body: JSON.stringify({ source: pdf.source, id: pdf.id, file: pdf.name }),
    headers: { 'Idempotency-Key': key },
    readError: readRefusal,
  })))
}

/** Edit a ready item's draft at `revision`. A changed item is refused with the item as it now is. */
export async function updateProcessingItem(
  id: string,
  revision: number,
  edit: ProcessingItemEdit,
): Promise<ProcessingItem> {
  const fields: Record<string, string | number> = { revision }
  for (const key of PROCESSING_ITEM_EDIT_KEYS) {
    const value = edit[key]
    if (value !== undefined) fields[key] = value
  }
  return requireItem(await prksApiRequest(itemPath(id), {
    method: 'PATCH',
    body: JSON.stringify(fields),
    readError: readRefusal,
  }))
}

/** A whole draft, as New File writes it: every field, the roles and the tags. */
export interface ProcessingDraftFill {
  title: string
  status_draft: string
  doc_type: string
  abstract: string
  author_text: string
  year: string
  published_date: string
  source_url: string
  publisher: string
  location: string
  edition: string
  journal: string
  volume: string
  issue: string
  pages: string
  isbn: string
  doi: string
  private_notes: string
  thumb_page: number | null
  target_folder_id: string
  roles: Array<{ person_id: string; role_type: string; credit_name: string }>
  tags: Array<{ id: string }>
}

/** Replace a ready item's whole draft at `revision`. */
export async function fillProcessingItem(id: string, revision: number, draft: ProcessingDraftFill): Promise<ProcessingItem> {
  return requireItem(await prksApiRequest(itemPath(id), {
    method: 'PATCH',
    body: JSON.stringify({ ...draft, revision }),
    readError: readRefusal,
  }))
}

/** Remove a ready item. The answer is its `deleted` marker. */
/** With `revision`, an item that somebody edited since stays. */
export async function deleteProcessingItem(id: string, revision?: number): Promise<ProcessingItem> {
  const query = revision === undefined ? undefined : { revision: String(revision) }
  return requireItem(await prksApiRequest(itemPath(id), { method: 'DELETE', query, readError: readRefusal }))
}

/** The revision of an uploaded item that nobody has edited. */
export const UNTOUCHED = 0

/** Take an uploaded item that nothing needs out of the queue, unless somebody edited it there. */
export async function dropUntouchedItem(id: string): Promise<void> {
  await deleteProcessingItem(id, UNTOUCHED).catch(() => undefined)
}

export interface ProcessingItemImported {
  itemId: string
  workId: string
  title: string
  created: boolean
}

/** Import one item into a Work. A retry answers with the same Work. */
/** A person the import creates, with the credits of the Work that name them. */
export interface ProcessingNewPerson {
  first_name: string
  last_name: string
  /** `position`: the credit's place among all credits of the Work. */
  credits: Array<{ position: number; role_type: string; credit_name: string }>
}

/** An item that becomes a further page, at the revision that this page knows. */
export interface PageItem { id: string; revision: number }

/** What a form chose for the import: refused when the draft changed since `revision`, or that Folder or one of those People or Tags is gone. */
export interface ProcessingImportChoice {
  revision: number
  targetFolderId: string
  personIds: readonly string[]
  tagIds: readonly string[]
  newPeople: readonly ProcessingNewPerson[]
  /** The items of the other pages of a source of pictures, in their order. */
  pages?: readonly PageItem[]
  /** The outside source a person took the PDF from. */
  savedFrom?: SavedFrom | null
}

export async function importProcessingItem(id: string, chosen?: ProcessingImportChoice | { revision: number }): Promise<ProcessingItemImported> {
  const body = JSON.stringify(chosen && 'targetFolderId' in chosen
    ? { revision: chosen.revision, target_folder_id: chosen.targetFolderId, person_ids: chosen.personIds, tag_ids: chosen.tagIds,
      new_people: chosen.newPeople, ...(chosen.savedFrom ? { saved_from: chosen.savedFrom } : {}),
      ...(chosen.pages?.length ? { page_items: chosen.pages } : {}) }
    : { revision: chosen?.revision })
  const payload = record(await prksApiRequest(itemPath(id, '/import'), { method: 'POST', body, readError: readRefusal }))
  if (!payload || !text(payload.item_id) || !text(payload.work_id) || !text(payload.title) || typeof payload.created !== 'boolean') {
    throw new ProcessingItemsResponseError('import answer')
  }
  return { itemId: payload.item_id, workId: payload.work_id, title: payload.title, created: payload.created }
}

/** The pictures become the last pages of a source of pictures, in this order. */
export async function importPages(workId: string, [first, ...others]: readonly PageItem[]): Promise<void> {
  await prksApiRequest(itemPath(first!.id, '/import'), {
    method: 'POST', body: JSON.stringify({ work_id: workId, revision: first!.revision, page_items: others }), readError: readRefusal,
  })
}

/** Import several items, each in its own transaction: one result per item, in order. */
export async function importProcessingItems(ids: readonly string[]): Promise<ProcessingImportResult[]> {
  const payload = record(await prksApiRequest(`${PROCESSING_ITEMS_PATH}/import`, {
    method: 'POST',
    body: JSON.stringify({ item_ids: ids }),
    readError: readRefusal,
  }))
  if (!payload || !Array.isArray(payload.results)) throw new ProcessingItemsResponseError('batch import answer')
  return payload.results.map((one) => {
    const raw = record(one)
    if (!raw || !text(raw.item_id) || typeof raw.ok !== 'boolean') throw new ProcessingItemsResponseError('import result')
    return {
      item_id: raw.item_id,
      ok: raw.ok,
      work_id: text(raw.work_id) ? raw.work_id : null,
      title: text(raw.title) ? raw.title : null,
      created: raw.created === true,
      code: text(raw.code) ? raw.code : null,
      message: text(raw.message) ? raw.message : null,
      item: parseProcessingItem(raw.item),
    }
  })
}

/** The same-origin URL of a ready item's uploaded PDF. */
export function processingItemSoundUrl(id: string): string {
  return `/api/processing-items/${encodeURIComponent(id)}/sound`
}

export function processingItemPdfUrl(id: string): string {
  return itemPath(id, '/pdf')
}

/** Whether the server said no. After anything else the request can have been carried out, and only its answer was lost. */
export function uploadWasRefused(error: unknown): error is PrksApiError {
  return error instanceof PrksApiError && !error.local
    && ((error.status >= 400 && error.status < 500) || ['MALWARE_SCAN_INCOMPLETE', 'PROCESSING_PICTURE_NOT_CHECKED', 'STORAGE_FULL', ...SOURCE_REFUSALS].includes(error.code ?? ''))
}
