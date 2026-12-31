import { t, type PlainMessageKey } from '../i18n'

/** What a file is made of. Each file has one. `backend/domain/search/bangs.py` says the same in SQL. */
export const WORK_FORMATS = ['pdf', 'video', 'sound', 'pictures', 'ebook', 'text', 'paper', 'none'] as const
export type WorkFormat = (typeof WORK_FORMATS)[number]

const BY_SOURCE: Readonly<Record<string, WorkFormat>> = {
  pdf: 'pdf', video: 'video', video_file: 'video', audio: 'sound', pictures: 'pictures', ebook: 'ebook', text: 'text',
}
const LABELS: Readonly<Record<WorkFormat, PlainMessageKey>> = {
  pdf: 'common.workFormat.pdf',
  video: 'common.workFormat.video',
  sound: 'common.workFormat.sound',
  pictures: 'common.workFormat.pictures',
  ebook: 'common.workFormat.ebook',
  text: 'common.workFormat.text',
  paper: 'common.workFormat.paper',
  none: 'common.workFormat.none',
}
export const WORK_FORMAT_ICONS: Readonly<Record<WorkFormat, string>> = {
  pdf: 'file-text', video: 'film', sound: 'music', pictures: 'image', ebook: 'book-open', text: 'scroll-text',
  paper: 'book', none: 'circle-dashed',
}

export function isWorkFormat(value: unknown): value is WorkFormat {
  return (WORK_FORMATS as readonly unknown[]).includes(value)
}

export function workFormatLabel(format: WorkFormat): string {
  return t(LABELS[format])
}

export function workFormat(work: { source_kind?: unknown; file_path?: unknown; copy_kind?: unknown } | null | undefined): WorkFormat {
  const kind = String(work?.source_kind ?? '').trim().toLowerCase()
  if (Object.hasOwn(BY_SOURCE, kind)) return BY_SOURCE[kind]!
  if (String(work?.file_path ?? '').trim()) return 'pdf'
  return work?.copy_kind === 'paper' ? 'paper' : 'none'
}

/** The document types that most videos have. The menu of types shows them first. */
export const VIDEO_DOC_TYPES = ['online', 'lecture', 'film', 'interview'] as const
