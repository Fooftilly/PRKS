/** Reads the DOI or ISBN that somebody typed, pasted or scanned. The server's own reading is `identifiers.py`. */
export type IdentifierKind = 'doi' | 'isbn'

export interface Identifier {
  kind: IdentifierKind
  /** The DOI as written, or the ISBN as 13 digits. */
  value: string
}

const DOI = /^10\.\d{4,9}(?:\.\d+)*\/\S+$/
/** What publishers put after the DOI in the address of a page. */
const PAGE_ENDING = /(?:\/(?:full|abstract|pdf|epdf|html|meta|summary|references)|\.pdf)$/i

function doiInAddress(text: string): string {
  const address = /^(?:https?:\/\/)?((?:[a-z\d-]+\.)+[a-z]{2,})(?::\d+)?(\/[^?#]*)/i.exec(text)
  const at = address?.[2].indexOf('/10.') ?? -1
  if (!address || at < 0) return ''
  let path = address[2].slice(at + 1)
  try {
    path = decodeURIComponent(path)
  } catch {
    return ''
  }
  return /(?:^|\.)doi\.org$/i.test(address[1]) ? path : path.replace(PAGE_ENDING, '')
}

function digitSum(digits: string): number {
  return [...digits].reduce((sum, digit, at) => sum + Number(digit) * (at % 2 ? 3 : 1), 0)
}

/** The ISBN as 13 digits; '' when its last digit does not fit the others. */
export function isbn13(text: string): string {
  const digits = text.replace(/[-\s\u2010-\u2015]/g, '').toUpperCase()
  if (/^97[89]\d{10}$/.test(digits)) return digitSum(digits) % 10 ? '' : digits
  if (!/^\d{9}[\dX]$/.test(digits)) return ''
  const sum = [...digits].reduce((total, digit, at) => total + (digit === 'X' ? 10 : Number(digit)) * (10 - at), 0)
  if (sum % 11) return ''
  const core = `978${digits.slice(0, 9)}`
  return core + String((10 - digitSum(core) % 10) % 10)
}

/** The one identifier `text` is, or null when it is anything else. */
export function readIdentifier(text: string): Identifier | null {
  const typed = text.trim()
  const doi = typed.replace(/^doi:\s*/i, '')
  if (DOI.test(doi)) return { kind: 'doi', value: doi }
  const linked = doiInAddress(typed)
  if (DOI.test(linked)) return { kind: 'doi', value: linked }
  const isbn = isbn13(typed.replace(/^isbn(?:-1[03])?:?\s*/i, ''))
  return isbn ? { kind: 'isbn', value: isbn } : null
}
