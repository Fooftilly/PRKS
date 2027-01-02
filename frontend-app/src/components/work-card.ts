/**
 * Shared Work-card presentation helpers. Routes hand already-effective rows;
 * this module does not fetch, queue, or overlay.
 */
import { reactive } from 'vue'
import { workFormat, workFormatLabel } from '../domain/work-format'
import { formatByteSize } from '../features/create-forms/new-file/byte-size'
import { formatters, t } from '../i18n'

export interface PrksWorkCardWork {
  id?: unknown
  title?: unknown
  status?: unknown
  file_path?: unknown
  source_url?: unknown
  thumb_url?: unknown
  thumb_page?: unknown
  doc_type?: unknown
  year?: unknown
  published_date?: unknown
  publisher?: unknown
  file_size_bytes?: unknown
  linked_authors?: unknown
  author_text?: unknown
  primary_author?: unknown
  primary_editor?: unknown
  source_kind?: unknown
  provider?: unknown
  provider_id?: unknown
  created_at?: unknown
  last_opened_at?: unknown
  linked_people?: unknown
  copy_kind?: unknown
  more_file_count?: unknown
  duration_ms?: unknown
  picture_count?: unknown
}

export interface PrksWorkCardOptions {
  subtitle?: string
  /** Replaces the author or editor line. Empty: no line. */
  credit?: string
  /** Compact date next to an icon. The subtitle remains the full localized description and fallback. */
  timestamp?: { icon: 'clock' | 'calendar-plus'; text: string }
  thumbPage?: unknown
  hideDocTypeBadge?: boolean
  suppressThumbnail?: boolean
  /** Where the search found the file, as JSON: the page of the file opens there. */
  found?: string
}

export const WORK_THUMB_PLACEHOLDER =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='

export function workCardTitle(work: PrksWorkCardWork | null | undefined): string {
  if (!work || work.title == null || work.title === '') return t('components.workCard.untitled')
  return String(work.title)
}

export function workCardId(work: PrksWorkCardWork | null | undefined): string {
  if (!work || work.id == null) return ''
  return String(work.id)
}

export function workCardHref(work: PrksWorkCardWork | null | undefined): string {
  const id = workCardId(work)
  return id ? `#/works/${id}` : ''
}

export function workCardStatus(work: PrksWorkCardWork | null | undefined): string {
  return work && work.status ? String(work.status) : ''
}

/** The name that the credit line of a card shows. */
export function workCreditName(work: PrksWorkCardWork): string {
  const names = [work.linked_authors, work.primary_author, work.author_text, work.primary_editor]
  return names.map((name) => (name == null ? '' : String(name).trim())).find(Boolean) ?? ''
}

/**
 * Linked Author(s) with those only author_text has, else author_text, else linked Editor. Never HTML.
 * An interview shows the bare name: a row does not say if it is the Author's or the Interviewee's.
 */
export function workCardCreditText(work: PrksWorkCardWork | null | undefined): string {
  if (!work) return ''
  let name = window.prksWholeAuthors?.(work) ?? ''
  if (!name && work.linked_authors != null) name = String(work.linked_authors).trim()
  if (!name && work.primary_author != null) name = String(work.primary_author).trim()
  if (name) return work.doc_type === 'interview' ? name : t('components.workCard.author', { name })
  if (work.author_text != null) {
    const at = String(work.author_text).trim()
    if (at) return work.doc_type === 'interview' ? at : t('components.workCard.author', { name: at })
  }
  name = work.primary_editor != null ? String(work.primary_editor).trim() : ''
  if (name) return t('components.workCard.editor', { name })
  return ''
}

/** `year` field, else leading YYYY from ISO `published_date`. Never HTML. */
export function workCardYearPlain(work: PrksWorkCardWork | null | undefined): string {
  if (!work) return ''
  const y = typeof work.year === 'string' ? work.year.trim() : ''
  if (y) return y
  const pd = typeof work.published_date === 'string' ? work.published_date.trim() : ''
  if (!pd) return ''
  const m = pd.match(/^(\d{4})/)
  return m ? m[1] : pd
}

// Search the labels on the card as well as the stored bibliographic fields.
export function workCardSearchFields(work: PrksWorkCardWork): unknown[] {
  return [
    workCardTitle(work), workCardCreditText(work), workCardYearPlain(work),
    workCardStatus(work), work.doc_type, window.prksDocTypeMeta?.(work.doc_type).label,
    work.author_text, work.linked_authors, work.primary_author, work.primary_editor,
    work.year, work.published_date, work.publisher,
  ]
}

/** Whether a file filter key (`nameFilterKey(query)`) finds a card by its fields or `extra` labels. */
export function workCardMatchesFilter(work: PrksWorkCardWork, needle: string, extra: readonly unknown[] = []): boolean {
  if (!needle) return true
  const texts = [...workCardSearchFields(work), ...extra].filter((value) => value != null).map(String)
  return window.prksTextsMatch(texts, needle)
}

export function workCardFileSizeLabel(work: PrksWorkCardWork | null | undefined): string {
  const bytes = Number(work?.file_size_bytes)
  return bytes > 0 ? formatByteSize(bytes) : ''
}

function lengthText(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (!minutes) return t('common.duration.seconds', { count: Math.max(1, Math.round(ms / 1000)) })
  const rest = minutes % 60
  if (minutes < 60) return t('common.duration.minutes', { count: minutes })
  return rest ? t('common.duration.hoursMinutes', { hours: Math.floor(minutes / 60), minutes: rest })
    : t('common.duration.hours', { count: minutes / 60 })
}

/** What the file is made of, and how large, long or many it is. */
export function workCardFormatLabel(work: PrksWorkCardWork): string {
  const format = workFormat(work)
  const length = Number(work.duration_ms)
  const pictures = Number(work.picture_count)
  const extent = length > 0 ? lengthText(length) : pictures > 0 ? formatters().number(pictures) : workCardFileSizeLabel(work)
  return extent ? t('components.workCard.format', { format: workFormatLabel(format), extent }) : workFormatLabel(format)
}

export function workCardHasPdf(work: PrksWorkCardWork | null | undefined): boolean {
  const filePath = work && work.file_path ? String(work.file_path).trim() : ''
  return !!filePath && filePath.startsWith('/api/assets/')
}

/**
 * Infer pdf vs video for the thumb slot. Matches `prksInferWorkSourceKind`:
 * explicit source_kind wins; otherwise a file_path is pdf. A source_url alone is only a link.
 */
export function workCardSourceKind(work: PrksWorkCardWork | null | undefined): string {
  const infer = window.prksInferWorkSourceKind
  if (typeof infer === 'function') return infer(work)
  if (!work) return ''
  const sk = String(work.source_kind || '').trim().toLowerCase()
  if (sk === 'video') return 'video'
  if (sk === 'pdf') return 'pdf'
  const fp = String(work.file_path || '').trim()
  if (fp) return 'pdf'
  return sk
}

/** How often the pages of a source of pictures changed in this window. */
const coverChanges = reactive(new Map<string, number>())

export function coverChanged(workId: string): void {
  coverChanges.set(workId, (coverChanges.get(workId) ?? 0) + 1)
}

/** The server makes its cover: a PDF, a source of pictures or an e-book. */
export function workCardHasCover(work: PrksWorkCardWork | null | undefined): boolean {
  return workCardHasPdf(work) || ['pictures', 'ebook'].includes(workCardSourceKind(work))
}

export function workCardResolvedThumbPage(
  work: PrksWorkCardWork | null | undefined,
  options: PrksWorkCardOptions = {},
): number {
  // The cover is the first page whatever the number, and the browser asks for a new number again.
  if (!workCardHasPdf(work)) return 1 + (coverChanges.get(workCardId(work)) ?? 0)
  const thumbPage = options.thumbPage != null ? options.thumbPage : work?.thumb_page
  const p = thumbPage != null && String(thumbPage).trim() !== '' ? Number(thumbPage) : null
  return p && Number.isFinite(p) && p > 0 ? Math.floor(p) : 1
}

export function workCardThumbUrl(
  work: PrksWorkCardWork | null | undefined,
  options: PrksWorkCardOptions = {},
): string {
  if (!work || options.suppressThumbnail === true) return ''
  const id = workCardId(work)
  if (workCardHasCover(work)) {
    const wid = encodeURIComponent(id.trim())
    if (!wid) return ''
    return `/api/works/${wid}/thumbnail?page=${encodeURIComponent(String(workCardResolvedThumbPage(work, options)))}`
  }
  if (workCardIsVideoKind(work) && work.thumb_url) {
    return String(work.thumb_url).trim()
  }
  return ''
}

export function workCardIsVideoKind(work: PrksWorkCardWork | null | undefined): boolean {
  return !workCardHasPdf(work) && ['video', 'video_file'].includes(workCardSourceKind(work))
}

export function workCardEmptyThumbTitle(
  work: PrksWorkCardWork | null | undefined,
  options: PrksWorkCardOptions = {},
): string {
  if (options.suppressThumbnail === true && (workCardHasCover(work) || workCardIsVideoKind(work))) return t('components.workCard.previewOffline')
  if (workCardIsVideoKind(work)) return t('components.workCard.noVideoPreview')
  if (workCardHasCover(work)) return t('components.workCard.noPreview')
  return workFormatLabel(workFormat(work))
}

/** Cached pages must not request thumbnails. Online pages keep them. */
export function workCardThumbOptions(
  offlineCached: boolean,
  extra: PrksWorkCardOptions = {},
): PrksWorkCardOptions {
  if (offlineCached) return { ...extra, suppressThumbnail: true }
  return extra
}

function workCardSourceField(work: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = work[key]
    if (value != null && value !== '') return String(value)
  }
  return ''
}

/**
 * Collection lifetime key: Work id plus effective thumb identity.
 * Parent noise (draft text, generation, overlay titles) must not live here.
 */
export function workCardCollectionFingerprint(
  works: readonly unknown[] | null | undefined,
  extra: { suppressThumbnail?: boolean } = {},
): string {
  const rows = Array.isArray(works) ? works : []
  const lines = rows.map((raw) => {
    const work = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    return [
      workCardSourceField(work, 'id'),
      workCardSourceField(work, 'thumb_page', 'thumbPage'),
      workCardSourceField(work, 'thumb_url', 'thumbUrl'),
      workCardSourceField(work, 'file_path', 'filePath'),
      workCardSourceField(work, 'source_kind', 'sourceKind'),
    ].join('\t')
  })
  return `${extra.suppressThumbnail ? '1' : '0'}\n${lines.join('\n')}`
}
