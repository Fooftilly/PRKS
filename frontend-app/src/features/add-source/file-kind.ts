import { bookType } from '../book/formats'
import { pictureType } from '../pictures/formats'
import { M4A_BRAND, soundOfName, soundType } from '../sound/formats'
import { decodeText } from '../text-file/decode'
import { textType } from '../text-file/formats'
import { videoType } from '../video-file/formats'

/** What a file is, read from its first bytes. Its name only tells apart what the bytes cannot. */
export type FileKind = 'pdf' | 'video' | 'audio' | 'picture' | 'ebook' | 'document' | 'text' | 'webPage' | 'archive' | 'empty' | 'unreadable' | 'unknown'

export interface KnownFile {
  readonly kind: FileKind
  /** As people call it: MP4, EPUB, Word. Empty when the kind says it all. */
  readonly format: string
}

const HEAD = 4096

const known = (kind: FileKind, format = ''): KnownFile => ({ kind, format })

const STARTS: ReadonlyArray<readonly [string, KnownFile]> = [
  ['%PDF-', known('pdf', 'PDF')],
  ['\x89PNG', known('picture', 'PNG')],
  ['\xff\xd8\xff', known('picture', 'JPEG')],
  ['GIF8', known('picture', 'GIF')],
  ['II*\0', known('picture', 'TIFF')],
  ['MM\0*', known('picture', 'TIFF')],
  ['II+\0', known('picture', 'TIFF')],
  ['MM\0+', known('picture', 'TIFF')],
  ['ID3', known('audio', 'MP3')],
  ['fLaC', known('audio', 'FLAC')],
  ['BM', known('picture', 'BMP')],
  ['FLV\x01', known('video', 'FLV')],
  ['\0\0\x01\xba', known('video', 'MPEG')],
  ['AT&TFORM', known('document', 'DjVu')],
  ['{\\rtf', known('document', 'RTF')],
  ['Rar!', known('archive', 'RAR')],
  ['7z\xbc\xaf', known('archive', '7z')],
  ['\x1f\x8b', known('archive', 'GZIP')],
]

const RIFF: Readonly<Record<string, KnownFile>> = {
  WEBP: known('picture', 'WebP'), WAVE: known('audio', 'WAV'), 'AVI ': known('video', 'AVI'),
}

const IFF: Readonly<Record<string, KnownFile>> = { AIFF: known('audio', 'AIFF'), AIFC: known('audio', 'AIFF') }

const OFFICE: Readonly<Record<string, KnownFile>> = {
  epub: known('ebook', 'EPUB'),
  docx: known('document', 'Word'), doc: known('document', 'Word'),
  xlsx: known('document', 'Excel'), xls: known('document', 'Excel'),
  pptx: known('document', 'PowerPoint'), ppt: known('document', 'PowerPoint'),
  odt: known('document', 'OpenDocument'), ods: known('document', 'OpenDocument'), odp: known('document', 'OpenDocument'),
  pages: known('document', 'Pages'),
}

function ending(name: string): string {
  return /\.([a-z\d]+)$/i.exec(name)?.[1].toLowerCase() ?? ''
}

// Not the marks that start and end UTF-16 or a color of a terminal.
const CONTROL = /[\0-\x08\x0e-\x1a]/

/** ISO media files name their brand after `ftyp`. */
function mediaBrand(brand: string, name: string): KnownFile {
  if (/^(hei[cxms]|hev[cx]|mif1|msf1)$/.test(brand)) return known('picture', 'HEIC')
  if (/^avi[fs]$/.test(brand)) return known('picture', 'AVIF')
  if (/^M4[AB] $/.test(brand)) return known('audio', 'M4A')
  // Many recorders write the brand that a video has too.
  if (soundOfName(name) === 'M4A' && M4A_BRAND.test(brand)) return known('audio', 'M4A')
  if (brand === 'qt  ') return known('video', 'MOV')
  return known('video', brand.startsWith('3g') ? '3GP' : 'MP4')
}

/** The first frame of an MP3 or AAC file: eleven set bits, then its version and layer. */
function soundFrame([sync, next]: Uint8Array): KnownFile | null {
  // FF FE starts a UTF-16 text; as a frame it would be layer I, which no MP3 has.
  if (sync !== 0xff || next === undefined || next === 0xfe || (next & 0xe0) !== 0xe0) return null
  if ((next & 0xf6) === 0xf0) return known('audio', 'AAC')
  return (next & 0x18) === 0x08 || !(next & 0x06) ? null : known('audio', 'MP3')
}

const TEXTS: Readonly<Record<string, KnownFile>> = { md: known('text', 'Markdown'), markdown: known('text', 'Markdown'), txt: known('text', 'Text') }

function textKind(bytes: Uint8Array, name: string): KnownFile | null {
  const named = TEXTS[ending(name)]
  if (named && !CONTROL.test(decodeText(bytes, true).text)) return named
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true })
  } catch {
    return null
  }
  if (CONTROL.test(text)) return null
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[^]*?-->\s*)?<!doctype html|^\s*<html/i.test(text)) return known('webPage', 'HTML')
  if (/<svg[\s>]/i.test(text)) return known('picture', 'SVG')
  return known('text')
}

function ofBytes(bytes: Uint8Array, name: string): KnownFile {
  const head = String.fromCharCode(...bytes)
  // A text can start with the letters of a short mark, such as BMW or FORM. Real pictures, sounds and archives hold control signs.
  if (TEXTS[ending(name)] && !/^(%PDF-|\{\\rtf|PK\x03\x04)/.test(head)) {
    const text = textKind(bytes, name)
    if (text?.kind === 'text') return text
  }
  const start = STARTS.find(([text]) => head.startsWith(text))
  if (start) return start[1]
  const frame = soundFrame(bytes)
  if (frame) return frame
  if (head.startsWith('RIFF')) return RIFF[head.slice(8, 12)] ?? known('unknown')
  if (head.startsWith('FORM')) return IFF[head.slice(8, 12)] ?? known('unknown')
  if (head.slice(4, 8) === 'ftyp') return mediaBrand(head.slice(8, 12), name)
  if (head.startsWith('\x1a\x45\xdf\xa3')) return known('video', head.includes('webm') ? 'WebM' : 'MKV')
  if (head.startsWith('OggS')) return head.includes('theora') ? known('video', 'Ogg') : known('audio', 'Ogg')
  if (head.startsWith('\x30\x26\xb2\x75')) return ending(name) === 'wma' ? known('audio', 'WMA') : known('video', 'WMV')
  if (head.slice(60, 68) === 'BOOKMOBI') return known('ebook', 'Kindle')
  if (head.startsWith('PK\x03\x04')) {
    if (head.includes('mimetypeapplication/epub+zip')) return OFFICE.epub
    if (head.includes('mimetypeapplication/vnd.oasis.opendocument')) return OFFICE.odt
    return OFFICE[ending(name)] ?? known('archive', 'ZIP')
  }
  if (head.startsWith('\xd0\xcf\x11\xe0')) return OFFICE[ending(name)] ?? known('document')
  return textKind(bytes, name) ?? known('unknown')
}

export async function fileKind(file: File): Promise<KnownFile> {
  if (!file.size) return known('empty')
  try {
    return ofBytes(new Uint8Array(await file.slice(0, HEAD).arrayBuffer()), file.name)
  } catch {
    // A dropped folder comes as a file that cannot be read.
    return known('unreadable')
  }
}

/** The type under which PRKS reads such a file, or null for a kind or format that it cannot show. */
export function typeOfKind({ kind, format }: KnownFile): string | null {
  if (kind === 'pdf') return 'application/pdf'
  if (kind === 'ebook') return bookType(format)
  if (kind === 'text') return textType(format)
  return kind === 'audio' ? soundType(format) : kind === 'video' ? videoType(format) : kind === 'picture' ? pictureType(format) : null
}

/** The file for the upload: PRKS says what it is, whatever the system calls it. A PDF stays as it is. */
export function asKnown(file: File, known: KnownFile): File {
  const type = known.kind === 'pdf' ? null : typeOfKind(known)
  return type && file.type !== type ? new File([file], file.name, { type, lastModified: file.lastModified }) : file
}
