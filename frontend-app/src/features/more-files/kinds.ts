import type { MoreFile } from '../../api/more-files'
import { t } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import { formatByteSize } from '../create-forms/new-file/byte-size'
import { clock } from '../places/place'

/** How PRKS shows a file. Null: it only saves it on the device. */
export type FileView = 'pdf' | 'sound' | 'video' | 'picture' | 'ebook' | 'table' | 'markdown'

/** These read the whole file into the page. */
export const MOST_BYTES: Partial<Record<FileView, number>> = { table: 30_000_000, markdown: 2_000_000 }

export function viewOf(file: Pick<MoreFile, 'kind' | 'name'>): FileView | null {
  if (file.kind !== 'file') return file.kind
  if (/\.(csv|tsv|tab)$/i.test(file.name)) return 'table'
  return /\.(md|markdown)$/i.test(file.name) ? 'markdown' : null
}

const ICONS: Record<FileView, string> = {
  pdf: 'file-text', sound: 'music', video: 'film', picture: 'image', ebook: 'book-open', table: 'table', markdown: 'file-text',
}

export function iconOf(file: Pick<MoreFile, 'kind' | 'name'>): string {
  const view = viewOf(file)
  return view ? ICONS[view] : 'file'
}

function kindName(file: MoreFile): string {
  switch (viewOf(file)) {
    case 'pdf': return t('moreFiles.kind.pdf')
    case 'sound': return t('moreFiles.kind.sound')
    case 'video': return t('moreFiles.kind.video')
    case 'picture': return t('moreFiles.kind.picture')
    case 'ebook': return t('moreFiles.kind.ebook')
    case 'table': return t('moreFiles.kind.table')
    case 'markdown': return t('moreFiles.kind.markdown')
    default: return t('moreFiles.kind.other')
  }
}

export function factsOf(file: MoreFile): string {
  const length = file.recording?.duration_ms
  return joinFacts([kindName(file), length ? clock(length / 1000) : '', formatByteSize(file.byte_size)])
}

/** What was made on the file while it was the main one. */
export function madeOn({ highlights, passages }: Pick<MoreFile, 'highlights' | 'passages'>): string {
  return joinFacts([
    highlights ? t('moreFiles.highlights', { count: highlights }) : '',
    passages ? t('moreFiles.passages', { count: passages }) : '',
  ])
}
