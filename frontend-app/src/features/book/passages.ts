/** Passages of a book: the marked words, and where they stand. */
import { shallowRef } from 'vue'
import { t } from '../../i18n'
import { refusalMessage } from '../passages/model'
import type { ReaderCapture } from '../projects/add-to-project'
import { cfiOf } from './cfi'
import type { BookHandle, BookOwner, ShownDocument } from './handle'
import type { MarkedText } from './marks'
import type { Book } from './package'
import type { Reading } from './reading'
import { chapterAt, lineAt } from './place'
import { readable, trimmed, type Section } from './section'

/** How much of the text around the marked words is kept, to find them again. */
const AROUND = 64

/** The mark of a Passage, as `prksWatchPassageMarkers` gives it for a book. */
export interface PassageMark extends MarkedText {
  readonly id: string
  readonly pageIndex: number
}

export interface BookCapture extends ReaderCapture {
  base_document_version: string
  capture_method: 'reader_text'
  capture_detail: { start: number; end: number; cfi: string; chapter: string; page_start: string; page_end: string }
  prefix: string
  suffix: string
  geometry: never[]
  annotation_id?: string
  corrects_passage_id?: string
}

/** The most characters of a chapter name that a Passage keeps. */
const MOST_NAME = 500
const short = (text: string) => Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, MOST_NAME).join('')

/** The cut can part the two halves of one sign. */
const around = (text: string) => text.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cs}]/gu, '')

function chapterIn(book: Book, section: Section, start: number, end: number): string {
  if (!book.lines) return short(book.contents[chapterAt(book, section, start)]?.label ?? '')
  const [first, last] = [lineAt(book, section, start), lineAt(book, section, end)]
  return first === last ? t('book.line', { line: first }) : t('book.lines', { first, last })
}

export function placeInText(reading: Reading, from: number, to: number) {
  const { book, section } = { book: reading.book.value, section: reading.section.value }
  const place = section && trimmed(section.text, from, to)
  if (!book || !section || !place) return null
  const { start, end } = place
  return {
    chapter: chapterIn(book, section, start, end),
    section: section.number, start, end, cfi: cfiOf(book, section, start, end), quote: readable(section, start, end),
    prefix: around(section.text.slice(Math.max(0, start - AROUND), start)), suffix: around(section.text.slice(end, end + AROUND)),
  }
}

export function useBookPassages(workId: string, assetId: string, reading: Reading, main = true) {
  const marks = shallowRef<readonly PassageMark[]>([])
  /** False until the marks were read once. */
  const known = shallowRef(false)
  const shown = shallowRef<ShownDocument | null>(null)
  let stopped = false

  const watching = !main ? undefined : window.prksWatchPassageMarkers?.(workId, assetId, (all) => {
    marks.value = all as readonly PassageMark[]
    if (shown.value) known.value = true
  }, () => shown.value)

  async function readDocument(): Promise<void> {
    try {
      const { value } = await window.prksReadAssetPages!(assetId)
      if (stopped) return
      shown.value = value
      watching?.repaint?.()
    } catch { /* A capture reads it again. */ }
  }
  if (main) void readDocument()

  function refuse(owner: () => boolean, message: string): null {
    if (owner()) void window.prksAlertDialog?.({ title: t('passages.capture.failed'), message })
    return null
  }

  async function capture(from: number, to: number, isShown: () => boolean, annotationId?: string): Promise<BookCapture | null> {
    const place = placeInText(reading, from, to)
    const section = reading.section.value
    if (!place || !section || !reading.book.value) return refuse(isShown, t('passages.capture.nothing'))
    const [first, last] = await Promise.all([reading.pageLabel(place.start), reading.pageLabel(place.end - 1)])
    if (!shown.value) await readDocument()
    if (!shown.value) return refuse(isShown, t('passages.capture.noDocument'))
    return {
      work_id: workId, asset_id: assetId, base_document_version: shown.value.document_version,
      page_index_start: place.section, page_index_end: place.section, page_label_start: first, page_label_end: last,
      quote: place.quote, prefix: place.prefix, suffix: place.suffix, geometry: [], capture_method: 'reader_text',
      capture_detail: { start: place.start, end: place.end, cfi: short(place.cfi) === place.cfi ? place.cfi : '', chapter: place.chapter, page_start: first, page_end: last },
      ...(annotationId ? { annotation_id: annotationId } : {}),
    }
  }

  /** Saves the marked words, and answers what the reader says then. Null when nothing was saved. */
  async function save(owner: BookOwner | null, handle: BookHandle, from: number, to: number, isShown: () => boolean, annotationId?: string): Promise<PassageNotice | null> {
    const corrected = handle.correction
    const made = await capture(from, to, isShown, annotationId)
    if (!made) return null
    const corrects = corrected && handle.correction === corrected ? corrected : ''
    if (corrects) {
      made.corrects_passage_id = corrects
      // The queue tells the panel of the capture before the write is done.
      handle.correction = ''
    }
    try {
      const saved = await window.prksCreatePassageDurably!(made)
      return owner && isShown() ? window.prksSavedPassageNotice?.(owner, { ...made, id: saved.entity_id }) ?? null : null
    } catch (error) {
      if (corrects && !handle.correction && (error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode !== 'entity_deleted') {
        handle.correction = corrects
        window.prksSync?.changed?.()
      }
      return refuse(isShown, refusalMessage(error, 'passages.capture.refused'))
    }
  }

  async function toProject(workTitle: string, from: number, to: number, isShown: () => boolean): Promise<void> {
    const made = await capture(from, to, isShown)
    if (!made || !window.prksAddPassageToProject) return
    try {
      const answer = await window.prksAddPassageToProject(made, workTitle, isShown)
      if ((answer === 'none' || answer === 'unavailable') && isShown()) {
        void window.prksAlertDialog?.({
          title: t('passages.capture.toProject'),
          message: answer === 'none' ? t('passages.capture.noProject') : t('passages.capture.projectsUnavailable'),
        })
      }
    } catch (error) {
      refuse(isShown, refusalMessage(error, 'passages.capture.refused'))
    }
  }

  return {
    marks, known, shown, readDocument, save, toProject,
    stop(): void {
      stopped = true
      watching?.()
    },
  }
}

export type BookPassages = ReturnType<typeof useBookPassages>
