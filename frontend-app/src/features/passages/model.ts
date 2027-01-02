import { t, type PlainMessageKey } from '../../i18n'

/** A Passage as `GET /api/works/{id}/passages` gives it, or a capture that waits for the server. */
export interface PassageRow {
  id: string
  work_id: string | null
  asset_id: string
  asset_state?: string
  /** The document a recorded Passage was captured on; null while the capture waits. */
  source_sha256?: string | null
  source_state: string
  /** The document a waiting capture names. */
  base_document_version?: string
  page_index_start: number
  page_index_end: number
  /** The labels the pages had at capture. They never change. */
  page_label_start: string
  page_label_end: string
  /** The labels the pages show now. Empty for none, for a replaced file and when the file could not be read. */
  current_page_label_start?: string
  current_page_label_end?: string
  quote: string
  capture_method: string
  capture_detail?: Readonly<Record<string, unknown>>
  title: string
  revision: number
  /** The earlier Passage that this capture corrects. */
  corrects_passage_id?: string | null
  /** The later captures that correct this Passage. */
  corrected_by?: string[]
  /** True for a capture the server has not recorded yet. */
  pending?: boolean
}

/** The text on one line, cut at a word when it is longer than `max` characters. */
export function excerpt(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  if (chars.length <= max) return line
  const cut = chars.slice(0, max).join('')
  const atWord = cut.lastIndexOf(' ')
  return `${(atWord > 0 ? cut.slice(0, atWord) : cut).trimEnd()}…`
}

/** A Passage as it says where it is: a row of the store, a capture, or what a link shows of it. */
export interface PassagePlaceNames {
  page_index_start: number
  page_index_end: number
  page_label_start?: string
  page_label_end?: string
  capture_method?: string
  capture_detail?: Readonly<Record<string, unknown>>
  chapter?: string | null
}

/** The chapter of a Passage from an e-book, or an empty text when it has none. Null for a Passage from a PDF. */
export function chapterOf({ chapter, capture_method: method, capture_detail: detail }: PassagePlaceNames): string | null {
  if (typeof chapter === 'string') return chapter
  return method === 'reader_text' ? (typeof detail?.chapter === 'string' ? detail.chapter : '') : null
}

function bookReference(row: PassagePlaceNames, chapter: string): string {
  const { page_label_start: first, page_label_end: last } = row
  if (first && last && first !== last) return t('passages.bookPages', { first, last })
  return first ? t('passages.bookPage', { page: first }) : chapter || t('passages.bookPart', { number: row.page_index_start + 1 })
}

/** Where the Passage is, for people: the captured labels and the PDF positions, or the printed page or the chapter of a book. */
export function pageReference(row: PassagePlaceNames): string {
  const chapter = chapterOf(row)
  if (chapter !== null) return bookReference(row, chapter)
  const page = row.page_index_start + 1
  const lastPage = row.page_index_end + 1
  const { page_label_start: first, page_label_end: last } = row
  if (page === lastPage) {
    return first && last ? t('passages.page', { label: first, page }) : t('passages.pdfPage', { page })
  }
  return first && last
    ? t('passages.pages', { first, last, page, lastPage })
    : t('passages.pdfPages', { page, lastPage })
}

/** The labels the pages show now, when PRKS knows them and they are not the captured labels. */
export function currentReference(row: PassageRow): string {
  const first = row.current_page_label_start ?? ''
  const last = row.current_page_label_end ?? ''
  // Both empty is also the answer for a file the server could not read.
  if (chapterOf(row) !== null || row.source_state !== 'current' || (!first && !last)) return ''
  if (first === row.page_label_start && last === row.page_label_end) return ''
  if (row.page_index_start === row.page_index_end) return t('passages.nowPage', { label: first })
  return t('passages.nowPages', {
    first: first || t('passages.unlabeledPage', { page: row.page_index_start + 1 }),
    last: last || t('passages.unlabeledPage', { page: row.page_index_end + 1 }),
  })
}

/** What a control or a dialog calls the Passage. */
export function passageName(row: Pick<PassageRow, 'title' | 'quote'>): string {
  return row.title || t('passages.untitled', { quote: excerpt(row.quote, 60) })
}

export const TITLE_MAX = 240
/** Python's `str.split()` whitespace, as local-store.js `PY_SPACE` reads a title before it counts it. */
const STORED_SPACES = /[\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/

/** Whether the store refuses the title as too long: it counts characters after it joins the words with one space. */
export function titleTooLong(text: string): boolean {
  return Array.from(text.split(STORED_SPACES).filter(Boolean).join(' ')).length > TITLE_MAX
}

/** The Asset that a managed PDF path names; empty for any other path. */
export function assetIdOf(filePath: string): string {
  return /^\/api\/assets\/(AS-[0-9A-Za-z-]+)\/content/.exec(filePath)?.[1] ?? ''
}

/** The message of each refusal code of the durable store. `prksPassageRefusalKey` (passage-state.js) holds the same table. */
const REFUSALS: Readonly<Record<string, PlainMessageKey>> = {
  scope_busy: 'passages.blocked.busy',
  entity_deleted: 'passages.blocked.deleting',
  dependency_failed: 'passages.blocked.dependency',
  invalid_envelope: 'passages.blocked.invalid',
  invalid_base: 'passages.blocked.invalid',
}

/** What to tell the user when the durable store refused a change; `fallback` for a failure it did not name. */
export function refusalMessage(error: unknown, fallback: PlainMessageKey): string {
  const code = (error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode
  return t((typeof code === 'string' && Object.hasOwn(REFUSALS, code) && REFUSALS[code]) || fallback)
}
