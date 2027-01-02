import { t, type LiveText } from '../../i18n'
import { bookType } from '../book/formats'
import { pictureType } from '../pictures/formats'
import { soundType } from '../sound/formats'
import { textType } from '../text-file/formats'
import { videoType } from '../video-file/formats'
import type { FileKind, KnownFile } from './file-kind'

const WHY = {
  video: 'addSource.refused.video',
  audio: 'addSource.refused.audio',
  picture: 'addSource.refused.picture',
  ebook: 'addSource.refused.ebook',
  document: 'addSource.refused.document',
  text: 'addSource.refused.text',
  webPage: 'addSource.refused.webPage',
  archive: 'addSource.refused.archive',
  empty: 'addSource.refused.empty',
  unreadable: 'addSource.refused.unreadable',
  unknown: 'addSource.refused.unknown',
} as const satisfies Record<Exclude<FileKind, 'pdf'>, string>

/** Why PRKS cannot take a file, and what to do instead. Null for a file that it takes. */
export function refusal({ kind, format }: KnownFile, name: string): LiveText | null {
  // A damaged PDF is not told as the text or the unknown bytes it holds.
  if (/\.pdf$/i.test(name) && (kind === 'unknown' || kind === 'text')) return () => t('addSource.refused.brokenPdf')
  if (kind === 'pdf' || (kind === 'audio' && soundType(format)) || (kind === 'video' && videoType(format)) || (kind === 'picture' && pictureType(format)) || (kind === 'ebook' && bookType(format)) || (kind === 'text' && textType(format))) return null
  return () => t(WHY[kind], { format: format ? ` (${format})` : '' })
}
